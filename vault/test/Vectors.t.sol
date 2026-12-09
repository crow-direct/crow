// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {MockERC3009Token} from "commerce-payments-test/mocks/MockERC3009Token.sol";
import {Test} from "forge-std/Test.sol";

import {CrestFactory} from "../src/CrestFactory.sol";
import {CrestVault} from "../src/CrestVault.sol";
import {ICrestList, ICrestVault} from "../src/ICrestVault.sol";

contract YesList {
    function allows(address, uint256, bytes32) external pure returns (bytes4) {
        return ICrestList.allows.selector;
    }
}

contract NoList {
    function allows(address, uint256, bytes32) external pure returns (bytes4) {
        return 0;
    }
}

contract RevertList {
    function allows(address, uint256, bytes32) external pure returns (bytes4) {
        revert("no");
    }
}

contract LongAnswerList {
    fallback() external {
        bytes4 yes = ICrestList.allows.selector;
        assembly {
            mstore(0, yes)
            mstore(0x20, 0)
            return(0, 0x40)
        }
    }
}

contract BurnList {
    fallback() external {
        while (true) {}
    }
}

interface IReceiveWithAuthorization {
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

contract VectorsTest is Test {
    string internal constant SPEC_SLIP_TYPE =
        "SignedGrant(uint256 parent,address controller,Caps caps,bytes32 salt,uint40 deadline,bytes note,address signer)AssetCaps(address asset,uint128 perSpend,uint128 perPeriod,uint128 lifetime,uint32 maxOpen)Caps(AssetCaps[] assets,uint32 period,uint40 expiresAt,bool mayDelegate,address list)";
    string internal constant DEPLOYED_SLIP_TYPE =
        "SignedGrant(uint256 parent,address controller,Caps caps,bytes32 salt,uint40 deadline,bytes note)Caps(uint128 perSpend,uint128 perPeriod,uint128 lifetime,uint32 maxOpen,uint32 period,uint40 expiresAt,bool mayDelegate,address list)";
    bytes32 internal constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    uint256 internal constant ROOT = 1;

    string internal json;
    MockERC3009Token internal token;
    address internal principal;
    address internal agent;
    address internal stranger;
    mapping(bytes32 kind => address) internal lists;

    function setUp() public {
        json = vm.readFile("test/vectors/evm.json");
        token = new MockERC3009Token("Mock USDC", "mUSDC", 6);
        principal = vm.parseJsonAddress(json, ".world.principal");
        agent = vm.parseJsonAddress(json, ".world.agent");
        stranger = makeAddr("stranger");
        assertEq(vm.addr(vm.parseJsonUint(json, ".world.principalKey")), principal);
        assertEq(vm.addr(vm.parseJsonUint(json, ".world.agentKey")), agent);
        assertEq(block.chainid, vm.parseJsonUint(json, ".world.chainId"));
        lists[keccak256("none")] = address(0);
        lists[keccak256("yes")] = address(new YesList());
        lists[keccak256("no")] = address(new NoList());
        lists[keccak256("revert")] = address(new RevertList());
        lists[keccak256("longAnswer")] = address(new LongAnswerList());
        lists[keccak256("burn")] = address(new BurnList());
        lists[keccak256("noCode")] = address(0xdead);
    }

    function test_vectors_charge() public {
        vm.pauseGasMetering();
        uint256 count;
        for (uint256 i; vm.keyExistsJson(json, _at(".charges", i)); i++) {
            emit log_named_string("vector", _name(_at(".charges", i)));
            _runCharge(i);
            count++;
        }
        assertGt(count, 0);
    }

    function test_vectors_deployedSlip() public {
        string memory p = ".slips.deployed";
        assertEq(vm.parseJsonString(json, string.concat(p, ".typeString")), DEPLOYED_SLIP_TYPE);
        ICrestVault.SignedGrant memory s = _deployedSlip(p);
        bytes32 capsHash = keccak256(
            abi.encode(
                keccak256(
                    "Caps(uint128 perSpend,uint128 perPeriod,uint128 lifetime,uint32 maxOpen,uint32 period,uint40 expiresAt,bool mayDelegate,address list)"
                ),
                s.caps
            )
        );
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256(bytes(DEPLOYED_SLIP_TYPE)),
                s.parent,
                s.controller,
                capsHash,
                s.salt,
                s.deadline,
                keccak256(s.note)
            )
        );
        assertEq(capsHash, vm.parseJsonBytes32(json, string.concat(p, ".capsHash")));
        assertEq(structHash, vm.parseJsonBytes32(json, string.concat(p, ".structHash")));

        CrestVault v = _vaultAt(vm.parseJsonAddress(json, ".slips.domain.verifyingContract"));
        bytes32 domain = _domainOf(v);
        assertEq(domain, vm.parseJsonBytes32(json, string.concat(p, ".domainSeparator")));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domain, structHash));
        assertEq(digest, vm.parseJsonBytes32(json, string.concat(p, ".digest")));
        assertEq(
            uint256(keccak256(abi.encode(s.parent, s.controller, s.salt))),
            uint256(vm.parseJsonBytes32(json, string.concat(p, ".grantId")))
        );

        uint256 cases;
        for (uint256 i; vm.keyExistsJson(json, _at(string.concat(p, ".cases"), i)); i++) {
            string memory c = _at(string.concat(p, ".cases"), i);
            uint256 snap = vm.snapshotState();
            vm.warp(vm.parseJsonUint(json, string.concat(c, ".submitAt")));
            bytes memory sig = vm.parseJsonBytes(json, string.concat(c, ".signature"));
            if (_isOk(c)) {
                uint256 id = v.grantBySig(s, sig);
                assertEq(id, uint256(vm.parseJsonBytes32(json, string.concat(c, ".expect.grantId"))), _name(c));
                assertEq(v.grantOf(s.controller), id, _name(c));
                assertEq(v.getGrant(id).parent, s.parent, _name(c));
            } else {
                vm.expectRevert(vm.parseJsonBytes(json, string.concat(c, ".expect.revertData")));
                v.grantBySig(s, sig);
                assertEq(v.grantOf(s.controller), 0, _name(c));
            }
            vm.revertToState(snap);
            cases++;
        }
        assertGt(cases, 0);
    }

    function test_vectors_specSlip() public view {
        string memory p = ".slips.spec";
        assertEq(vm.parseJsonString(json, string.concat(p, ".typeString")), SPEC_SLIP_TYPE);
        string memory m = string.concat(p, ".message");
        address signer = vm.parseJsonAddress(json, string.concat(m, ".signer"));
        assertEq(vm.addr(vm.parseJsonUint(json, string.concat(p, ".signerKey"))), signer);
        bytes32 domain = keccak256(
            abi.encode(
                DOMAIN_TYPEHASH,
                keccak256(bytes(vm.parseJsonString(json, ".slips.domain.name"))),
                keccak256(bytes(vm.parseJsonString(json, ".slips.domain.version"))),
                vm.parseJsonUint(json, ".slips.domain.chainId"),
                vm.parseJsonAddress(json, ".slips.domain.verifyingContract")
            )
        );
        uint256 cases;
        for (uint256 i; vm.keyExistsJson(json, _at(string.concat(p, ".cases"), i)); i++) {
            cases++;
            string memory c = _at(string.concat(p, ".cases"), i);
            bytes32 capsHash = _specCapsHash(m, c);
            assertEq(capsHash, vm.parseJsonBytes32(json, string.concat(c, ".capsHash")), _name(c));
            bytes32 structHash = keccak256(
                abi.encode(
                    keccak256(bytes(SPEC_SLIP_TYPE)),
                    vm.parseJsonUint(json, string.concat(m, ".parent")),
                    vm.parseJsonAddress(json, string.concat(m, ".controller")),
                    capsHash,
                    vm.parseJsonBytes32(json, string.concat(m, ".salt")),
                    vm.parseJsonUint(json, string.concat(m, ".deadline")),
                    keccak256(vm.parseJsonBytes(json, string.concat(m, ".note"))),
                    signer
                )
            );
            assertEq(structHash, vm.parseJsonBytes32(json, string.concat(c, ".structHash")), _name(c));
            bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domain, structHash));
            assertEq(digest, vm.parseJsonBytes32(json, string.concat(c, ".digest")), _name(c));
            bytes memory sig = vm.parseJsonBytes(json, string.concat(c, ".signature"));
            (bytes32 r, bytes32 s, uint8 v) = _split(sig);
            assertEq(ecrecover(digest, v, r, s), signer, _name(c));
        }
        assertGt(cases, 0);
    }

    function _runCharge(uint256 i) internal {
        string memory p = _at(".charges", i);
        vm.warp(vm.parseJsonUint(json, ".world.now"));
        uint256 fee = vm.parseJsonUint(json, string.concat(p, ".feeBps"));
        CrestFactory f = new CrestFactory(fee, fee == 0 ? address(0) : makeAddr("fee recipient"));
        CrestVault v = CrestVault(f.create(principal, address(token), bytes32(i)));
        uint256 id = _setUpCharge(v, p);
        token.mint(address(v), vm.parseJsonUint(json, string.concat(p, ".balance")));
        for (uint256 j; vm.keyExistsJson(json, _at(string.concat(p, ".before"), j)); j++) {
            _chargeBefore(v, _at(string.concat(p, ".before"), j));
        }

        ICrestVault.Grant memory agentBefore = v.getGrant(id);
        ICrestVault.Grant memory rootBefore = v.getGrant(ROOT);
        uint256 owedBefore = v.feeOwed();
        string memory c = string.concat(p, ".charge");
        uint256 amount = vm.parseJsonUint(json, string.concat(c, ".amount"));
        uint256 validBefore = vm.parseJsonUint(json, string.concat(c, ".validBefore"));
        bytes32 commitment = vm.parseJsonBytes32(json, string.concat(c, ".commitment"));
        address controller = _role(vm.parseJsonString(json, string.concat(c, ".controller")));
        bool ok = keccak256(bytes(vm.parseJsonString(json, string.concat(p, ".expect.result")))) == keccak256("ok");

        bytes memory revertData = ok ? bytes("") : vm.parseJsonBytes(json, string.concat(p, ".expect.revertData"));
        bool byStranger = _role(vm.parseJsonString(json, string.concat(c, ".caller"))) != address(this);
        uint256 gas = vm.parseJsonUint(json, string.concat(c, ".gas"));
        bytes32 counterparty = vm.parseJsonBytes32(json, string.concat(c, ".counterparty"));
        bytes32 nonce = vm.parseJsonBytes32(json, string.concat(c, ".nonce"));
        vm.resumeGasMetering();
        if (!ok) vm.expectRevert(revertData);
        if (byStranger) vm.prank(stranger);
        if (gas == 0) v.charge(controller, amount, counterparty, commitment, validBefore, nonce);
        else v.charge{gas: gas}(controller, amount, counterparty, commitment, validBefore, nonce);
        vm.pauseGasMetering();

        if (ok) {
            _assertCounters(v.getGrant(id), string.concat(p, ".expect.after.agent"), p);
            _assertCounters(v.getGrant(ROOT), string.concat(p, ".expect.after.root"), p);
            assertEq(v.feeOwed(), vm.parseJsonUint(json, string.concat(p, ".expect.after.feeOwed")), _name(p));
            uint256 had = token.balanceOf(address(this));
            IReceiveWithAuthorization(address(token)).receiveWithAuthorization(
                address(v), address(this), amount, 0, validBefore, nonce, ""
            );
            assertEq(token.balanceOf(address(this)) - had, amount, _name(p));
        } else {
            _assertUnchanged(v.getGrant(id), agentBefore, p);
            _assertUnchanged(v.getGrant(ROOT), rootBefore, p);
            assertEq(v.feeOwed(), owedBefore, _name(p));
        }
    }

    function _chargeBefore(CrestVault v, string memory b) internal {
        uint256 amount = vm.parseJsonUint(json, string.concat(b, ".amount"));
        bytes32 commitment = vm.parseJsonBytes32(json, string.concat(b, ".commitment"));
        bytes32 nonce = vm.parseJsonBytes32(json, string.concat(b, ".nonce"));
        bytes32 counterparty = vm.parseJsonBytes32(json, string.concat(b, ".counterparty"));
        uint256 validBefore = vm.parseJsonUint(json, string.concat(b, ".validBefore"));
        vm.resumeGasMetering();
        v.charge(agent, amount, counterparty, commitment, validBefore, nonce);
        vm.pauseGasMetering();
        if (vm.parseJsonBool(json, string.concat(b, ".pull"))) {
            IReceiveWithAuthorization(address(token)).receiveWithAuthorization(
                address(v), address(this), amount, 0, validBefore, nonce, ""
            );
        }
        if (vm.parseJsonBool(json, string.concat(b, ".end"))) v.endCommitment(commitment);
        vm.warp(block.timestamp + vm.parseJsonUint(json, string.concat(b, ".warpAfter")));
    }

    function _setUpCharge(CrestVault v, string memory p) internal returns (uint256 id) {
        vm.startPrank(principal);
        v.setModule(address(this), address(this), "");
        if (!vm.parseJsonBool(json, string.concat(p, ".moduleEnabled"))) v.setModule(address(this), address(0), "");
        v.setCaps(ROOT, _caps(string.concat(p, ".rootCaps")), "");
        id = v.grant(
            ROOT, agent, _caps(string.concat(p, ".agentCaps")), vm.parseJsonBytes32(json, ".world.agentSalt"), ""
        );
        assertEq(id, uint256(vm.parseJsonBytes32(json, ".world.agentGrant")));
        _applyState(v, id, vm.parseJsonString(json, string.concat(p, ".agentState")));
        _applyState(v, ROOT, vm.parseJsonString(json, string.concat(p, ".rootState")));
        vm.stopPrank();
    }

    function _applyState(CrestVault v, uint256 id, string memory state) internal {
        bytes32 s = keccak256(bytes(state));
        if (s == keccak256("paused")) v.setPaused(id, true, "");
        else if (s == keccak256("closed")) v.close(id, "");
        else assertEq(s, keccak256("open"));
    }

    function _caps(string memory p) internal view returns (ICrestVault.Caps memory) {
        return ICrestVault.Caps({
            perSpend: uint128(vm.parseJsonUint(json, string.concat(p, ".perSpend"))),
            perPeriod: uint128(vm.parseJsonUint(json, string.concat(p, ".perPeriod"))),
            lifetime: uint128(vm.parseJsonUint(json, string.concat(p, ".lifetime"))),
            maxOpen: uint32(vm.parseJsonUint(json, string.concat(p, ".maxOpen"))),
            period: uint32(vm.parseJsonUint(json, string.concat(p, ".period"))),
            expiresAt: uint40(vm.parseJsonUint(json, string.concat(p, ".expiresAt"))),
            mayDelegate: vm.parseJsonBool(json, string.concat(p, ".mayDelegate")),
            list: lists[keccak256(bytes(vm.parseJsonString(json, string.concat(p, ".list"))))]
        });
    }

    function _deployedSlip(string memory p) internal view returns (ICrestVault.SignedGrant memory s) {
        string memory m = string.concat(p, ".message");
        string memory c = string.concat(m, ".caps");
        s.parent = vm.parseJsonUint(json, string.concat(m, ".parent"));
        s.controller = vm.parseJsonAddress(json, string.concat(m, ".controller"));
        s.caps = ICrestVault.Caps({
            perSpend: uint128(vm.parseJsonUint(json, string.concat(c, ".perSpend"))),
            perPeriod: uint128(vm.parseJsonUint(json, string.concat(c, ".perPeriod"))),
            lifetime: uint128(vm.parseJsonUint(json, string.concat(c, ".lifetime"))),
            maxOpen: uint32(vm.parseJsonUint(json, string.concat(c, ".maxOpen"))),
            period: uint32(vm.parseJsonUint(json, string.concat(c, ".period"))),
            expiresAt: uint40(vm.parseJsonUint(json, string.concat(c, ".expiresAt"))),
            mayDelegate: vm.parseJsonBool(json, string.concat(c, ".mayDelegate")),
            list: vm.parseJsonAddress(json, string.concat(c, ".list"))
        });
        s.salt = vm.parseJsonBytes32(json, string.concat(m, ".salt"));
        s.deadline = uint40(vm.parseJsonUint(json, string.concat(m, ".deadline")));
        s.note = vm.parseJsonBytes(json, string.concat(m, ".note"));
    }

    function _specCapsHash(string memory m, string memory c) internal view returns (bytes32) {
        bytes32 assetTypehash =
            keccak256("AssetCaps(address asset,uint128 perSpend,uint128 perPeriod,uint128 lifetime,uint32 maxOpen)");
        bytes32 capsTypehash = keccak256(
            "Caps(AssetCaps[] assets,uint32 period,uint40 expiresAt,bool mayDelegate,address list)AssetCaps(address asset,uint128 perSpend,uint128 perPeriod,uint128 lifetime,uint32 maxOpen)"
        );
        bytes memory items;
        for (uint256 i; vm.keyExistsJson(json, _at(string.concat(c, ".assets"), i)); i++) {
            string memory a = _at(string.concat(c, ".assets"), i);
            items = bytes.concat(
                items,
                keccak256(
                    abi.encode(
                        assetTypehash,
                        vm.parseJsonAddress(json, string.concat(a, ".asset")),
                        uint128(vm.parseJsonUint(json, string.concat(a, ".perSpend"))),
                        uint128(vm.parseJsonUint(json, string.concat(a, ".perPeriod"))),
                        uint128(vm.parseJsonUint(json, string.concat(a, ".lifetime"))),
                        uint32(vm.parseJsonUint(json, string.concat(a, ".maxOpen")))
                    )
                )
            );
        }
        string memory k = string.concat(m, ".caps");
        return keccak256(
            abi.encode(
                capsTypehash,
                keccak256(items),
                uint32(vm.parseJsonUint(json, string.concat(k, ".period"))),
                uint40(vm.parseJsonUint(json, string.concat(k, ".expiresAt"))),
                vm.parseJsonBool(json, string.concat(k, ".mayDelegate")),
                vm.parseJsonAddress(json, string.concat(k, ".list"))
            )
        );
    }

    function _vaultAt(address at) internal returns (CrestVault v) {
        CrestVault impl = new CrestVault(0, address(0));
        vm.etch(at, address(impl).code);
        v = CrestVault(at);
        v.initialize(principal, address(token), address(0), 0);
    }

    function _domainOf(CrestVault v) internal view returns (bytes32) {
        (, string memory name, string memory version, uint256 chainId, address verifying,,) = v.eip712Domain();
        assertEq(name, vm.parseJsonString(json, ".slips.domain.name"));
        assertEq(version, vm.parseJsonString(json, ".slips.domain.version"));
        assertEq(chainId, vm.parseJsonUint(json, ".slips.domain.chainId"));
        assertEq(verifying, address(v));
        return keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256(bytes(name)), keccak256(bytes(version)), chainId, verifying)
        );
    }

    function _assertCounters(ICrestVault.Grant memory g, string memory e, string memory p) internal view {
        assertEq(g.spent, vm.parseJsonUint(json, string.concat(e, ".spent")), _name(p));
        assertEq(g.inPeriod, vm.parseJsonUint(json, string.concat(e, ".inPeriod")), _name(p));
        assertEq(g.open, vm.parseJsonUint(json, string.concat(e, ".open")), _name(p));
    }

    function _assertUnchanged(ICrestVault.Grant memory g, ICrestVault.Grant memory was, string memory p)
        internal
        view
    {
        assertEq(g.spent, was.spent, _name(p));
        assertEq(g.inPeriod, was.inPeriod, _name(p));
        assertEq(g.windowEnd, was.windowEnd, _name(p));
        assertEq(g.open, was.open, _name(p));
    }

    function _role(string memory role) internal view returns (address) {
        bytes32 r = keccak256(bytes(role));
        if (r == keccak256("module")) return address(this);
        if (r == keccak256("agent")) return agent;
        if (r == keccak256("stranger")) return stranger;
        revert(string.concat("unknown role ", role));
    }

    function _isOk(string memory c) internal view returns (bool) {
        return keccak256(bytes(vm.parseJsonString(json, string.concat(c, ".expect.result")))) == keccak256("ok");
    }

    function _name(string memory p) internal view returns (string memory) {
        return vm.parseJsonString(json, string.concat(p, ".name"));
    }

    function _at(string memory path, uint256 i) internal pure returns (string memory) {
        return string.concat(path, "[", vm.toString(i), "]");
    }

    function _split(bytes memory sig) internal pure returns (bytes32 r, bytes32 s, uint8 v) {
        assembly {
            r := mload(add(sig, 0x20))
            s := mload(add(sig, 0x40))
            v := byte(0, mload(add(sig, 0x60)))
        }
    }
}

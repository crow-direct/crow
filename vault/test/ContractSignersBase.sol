// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {HoldbackTypes as H} from "holdback/HoldbackTypes.sol";

import {CrestVault} from "../src/CrestVault.sol";
import {ICrestVault} from "../src/ICrestVault.sol";
import {VaultBuyerBase} from "./VaultBuyerBase.sol";
import {MultisigOwner, SmartAccount} from "./mocks/Signers.sol";

/// Contract owners and contract agents (T-711): a 2-of-3 multisig in Safe's way and an ERC-4337-style account, each
/// signing through ERC-1271. `teamVault` belongs to the multisig and `accountVault` to the account; in each, the agent
/// is another smart account (`agentAccount`), granted one hold per deal and three a day, paying the test merchant only.
abstract contract ContractSignersBase is VaultBuyerBase {
    bytes32 internal constant CAPS_TYPEHASH = keccak256(
        "Caps(uint128 perSpend,uint128 perPeriod,uint128 lifetime,uint32 maxOpen,uint32 period,uint40 expiresAt,bool mayDelegate,address list)"
    );
    bytes32 internal constant SIGNED_GRANT_TYPEHASH = keccak256(
        "SignedGrant(uint256 parent,address controller,Caps caps,bytes32 salt,uint40 deadline,bytes note,address signer)Caps(uint128 perSpend,uint128 perPeriod,uint128 lifetime,uint32 maxOpen,uint32 period,uint40 expiresAt,bool mayDelegate,address list)"
    );
    uint256 internal constant OWNER1_PK = 0x0E1;
    uint256 internal constant OWNER2_PK = 0x0E2;
    uint256 internal constant OWNER3_PK = 0x0E3;
    uint256 internal constant ACCOUNT_OWNER_PK = 0xACC0;
    uint256 internal constant AGENT_OWNER_PK = 0xA6E7;

    enum Kind {
        None,
        Key,
        Multisig,
        Account
    }

    MultisigOwner internal team;
    SmartAccount internal ownerAccount;
    SmartAccount internal agentAccount;
    CrestVault internal teamVault;
    CrestVault internal accountVault;
    uint256 internal teamAgentGrant;
    uint256 internal accountAgentGrant;

    mapping(address => Kind) internal kindOf;
    mapping(address => uint256[]) internal keysOf;

    function setUp() public virtual override {
        super.setUp();
        address[] memory owners = new address[](3);
        (owners[0], owners[1], owners[2]) = (vm.addr(OWNER1_PK), vm.addr(OWNER2_PK), vm.addr(OWNER3_PK));
        team = new MultisigOwner(owners, 2);
        ownerAccount = new SmartAccount(vm.addr(ACCOUNT_OWNER_PK), true);
        agentAccount = new SmartAccount(vm.addr(AGENT_OWNER_PK), true);
        _register(address(team), Kind.Multisig, _two(OWNER1_PK, OWNER3_PK));
        _register(address(ownerAccount), Kind.Account, _one(ACCOUNT_OWNER_PK));
        _register(address(agentAccount), Kind.Account, _one(AGENT_OWNER_PK));
        _register(buyer, Kind.Key, _one(BUYER_PK));
        _register(principal, Kind.Key, _one(PRINCIPAL_PK));
        teamVault = CrestVault(factory.create(address(team), address(usdc), bytes32("team")));
        accountVault = CrestVault(factory.create(address(ownerAccount), address(usdc), bytes32("account")));
        teamAgentGrant = _setUpVault(teamVault, address(team));
        accountAgentGrant = _setUpVault(accountVault, address(ownerAccount));
    }

    /// The owner, a contract, sets its vault up by transaction, as a contract always could.
    function _setUpVault(CrestVault v, address owner) internal returns (uint256 g) {
        vm.startPrank(owner);
        v.setModule(address(module), module.payee(), "");
        g = v.grant(ROOT, address(agentAccount), _caps(HOLD, 3 * HOLD, type(uint128).max, 2, true, true), 0, "");
        allowList.set(v, g, _merchant(), true, "");
        vm.stopPrank();
        usdc.mint(address(v), 100 * HOLD);
    }

    function _register(address who, Kind k, uint256[] memory pks) internal {
        kindOf[who] = k;
        delete keysOf[who];
        for (uint256 i; i < pks.length; i++) {
            keysOf[who].push(pks[i]);
        }
    }

    function _one(uint256 a) internal pure returns (uint256[] memory k) {
        k = new uint256[](1);
        k[0] = a;
    }

    function _two(uint256 a, uint256 b) internal pure returns (uint256[] memory k) {
        k = new uint256[](2);
        (k[0], k[1]) = (a, b);
    }

    /// `who`'s signature of `hash` as its kind makes it: a key's ECDSA, the owners' signatures over the multisig's
    /// wrapped hash in ascending owner order, or the owner's signature over the account's wrapped hash. Anything else
    /// gets 65 zero bytes.
    function _sigOf(address who, bytes32 hash) internal view returns (bytes memory sig) {
        Kind k = kindOf[who];
        uint256[] memory pks = keysOf[who];
        if (k == Kind.Key) return _ecdsa(pks[0], hash);
        if (k == Kind.Account) return _ecdsa(pks[0], SmartAccount(who).messageHash(hash));
        if (k == Kind.Multisig) {
            bytes32 h = MultisigOwner(who).messageHash(hash);
            for (uint256 i; i < pks.length; i++) {
                for (uint256 j = i + 1; j < pks.length; j++) {
                    if (vm.addr(pks[j]) < vm.addr(pks[i])) (pks[i], pks[j]) = (pks[j], pks[i]);
                }
            }
            for (uint256 i; i < pks.length; i++) {
                sig = abi.encodePacked(sig, _ecdsa(pks[i], h));
            }
            return sig;
        }
        return new bytes(65);
    }

    /// The vault's buyer signature for `message`, naming `signer` and carrying its signature of `digest`.
    function _blob(bytes memory message, bytes32 digest, address signer) internal view returns (bytes memory) {
        return abi.encode(address(module), message, signer, _sigOf(signer, digest));
    }

    function _agreeFor(H.Terms memory t, address signer) internal view returns (H.Agree memory a) {
        a = H.Agree({nonce: keccak256("agree"), expiresAt: t.timing.offerExpiresAt, signature: ""});
        a.signature = _blob(abi.encodeCall(module.agreeMessage, (t, a)), _agreeDigest(t, a), signer);
    }

    function _fundFor(H.Terms memory t, address signer) internal returns (bytes32) {
        return module.agreeAndFund(
            t,
            _sellerSig(t, SELLER_PK),
            _acceptance(t, ADJ_PK),
            _agreeFor(t, signer),
            H.Funding({signature: new bytes(65)})
        );
    }

    function _earlyFor(H.Terms memory t, bytes32 id, address signer) internal view returns (Early memory e) {
        (e.d, e.k) = _deliveryTo(t.buyer);
        e.dsig = _deliverySig(id, e.d, SELLER_PK);
        e.m = H.EarlyAccept({
            attempt: 1,
            deliveryHash: hx.delivery(id, e.d),
            nonce: keccak256("early"),
            expiresAt: type(uint64).max,
            signature: ""
        });
        e.m.signature =
            _blob(abi.encodeCall(module.earlyAcceptMessage, (id, t.buyer, e.m)), _earlyDigest(t, id, e.m), signer);
    }

    function _mutualFor(H.Terms memory t, bytes32 id, H.Payout[] memory payouts, address signer)
        internal
        view
        returns (H.Mutual memory m)
    {
        m.payouts = payouts;
        m.nonce = keccak256("mutual");
        m.expiresAt = type(uint64).max;
        m.buyerSignature =
            _blob(abi.encodeCall(module.mutualMessage, (id, t.buyer, m)), _mutualDigest(t, id, m), signer);
        m.sellerSignature = _sign(SELLER_PK, hx.mutual(id, t.token, m));
    }

    function _slipDigest(CrestVault v, ICrestVault.SignedGrant memory s) internal view returns (bytes32) {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Crest"),
                keccak256("1"),
                block.chainid,
                address(v)
            )
        );
        bytes32 structHash = keccak256(
            abi.encode(
                SIGNED_GRANT_TYPEHASH,
                s.parent,
                s.controller,
                keccak256(abi.encode(CAPS_TYPEHASH, s.caps)),
                s.salt,
                s.deadline,
                keccak256(s.note),
                s.signer
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", domain, structHash));
    }

    /// A slip `signer` signs for `controller` under `parentId`: one hold per deal, no delegation, one hour to land.
    function _slipBy(CrestVault v, address signer, uint256 parentId, address controller, bytes32 salt)
        internal
        view
        returns (ICrestVault.SignedGrant memory s, bytes memory sig)
    {
        s = ICrestVault.SignedGrant({
            parent: parentId,
            controller: controller,
            caps: _caps(HOLD, 2 * HOLD, type(uint128).max, 1, false, false),
            salt: salt,
            deadline: uint40(vm.getBlockTimestamp() + 1 hours),
            note: "a slip from a contract",
            signer: signer
        });
        sig = _sigOf(signer, _slipDigest(v, s));
    }
}

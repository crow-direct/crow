import { encodeAbiParameters, encodeErrorResult, hashDomain, hashStruct, hashTypedData, keccak256, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const pk = "0x" + "0A11CE5".padStart(64, "0");
const signer = privateKeyToAccount(pk);
const controller = privateKeyToAccount("0x" + "5AB".padStart(64, "0")).address;
const vault = "0x5100000000000000000000000000000000000051";
const list = "0x000000000000000000000000000000000000115f";
const domain = { name: "Crest", version: "1", chainId: 31337, verifyingContract: vault };

const deployedTypes = {
  SignedGrant: [
    { name: "parent", type: "uint256" }, { name: "controller", type: "address" }, { name: "caps", type: "Caps" },
    { name: "salt", type: "bytes32" }, { name: "deadline", type: "uint40" }, { name: "note", type: "bytes" },
  ],
  Caps: [
    { name: "perSpend", type: "uint128" }, { name: "perPeriod", type: "uint128" }, { name: "lifetime", type: "uint128" },
    { name: "maxOpen", type: "uint32" }, { name: "period", type: "uint32" }, { name: "expiresAt", type: "uint40" },
    { name: "mayDelegate", type: "bool" }, { name: "list", type: "address" },
  ],
};
const caps = { perSpend: 1000000n, perPeriod: 3000000n, lifetime: 10000000n, maxOpen: 2, period: 86400, expiresAt: 1702592000, mayDelegate: false, list };
const msg = { parent: 1n, controller, caps, salt: "0x" + "01".padStart(64, "0"), deadline: 1700003600, note: "0x6e6f7465" };

const slip = { signer: signer.address, controller };
slip.deployed = {
  domainSeparator: hashDomain({ domain, types: { EIP712Domain: [ { name: "name", type: "string" }, { name: "version", type: "string" }, { name: "chainId", type: "uint256" }, { name: "verifyingContract", type: "address" } ] } }),
  capsHash: hashStruct({ data: caps, primaryType: "Caps", types: deployedTypes }),
  structHash: hashStruct({ data: msg, primaryType: "SignedGrant", types: deployedTypes }),
  digest: hashTypedData({ domain, types: deployedTypes, primaryType: "SignedGrant", message: msg }),
  signature: await signer.signTypedData({ domain, types: deployedTypes, primaryType: "SignedGrant", message: msg }),
  digestChain1: hashTypedData({ domain: { ...domain, chainId: 1 }, types: deployedTypes, primaryType: "SignedGrant", message: msg }),
  signatureChain1: await signer.signTypedData({ domain: { ...domain, chainId: 1 }, types: deployedTypes, primaryType: "SignedGrant", message: msg }),
  grantId: keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "address" }, { type: "bytes32" }], [1n, controller, msg.salt])),
};

const specTypes = {
  SignedGrant: [
    { name: "parent", type: "uint256" }, { name: "controller", type: "address" }, { name: "caps", type: "Caps" },
    { name: "salt", type: "bytes32" }, { name: "deadline", type: "uint40" }, { name: "note", type: "bytes" }, { name: "signer", type: "address" },
  ],
  AssetCaps: [
    { name: "asset", type: "address" }, { name: "perSpend", type: "uint128" }, { name: "perPeriod", type: "uint128" },
    { name: "lifetime", type: "uint128" }, { name: "maxOpen", type: "uint32" },
  ],
  Caps: [
    { name: "assets", type: "AssetCaps[]" }, { name: "period", type: "uint32" }, { name: "expiresAt", type: "uint40" },
    { name: "mayDelegate", type: "bool" }, { name: "list", type: "address" },
  ],
};
const A = "0x1000000000000000000000000000000000000001";
const B = "0x2000000000000000000000000000000000000002";
const ac = (asset, n) => ({ asset, perSpend: 1000000n * n, perPeriod: 3000000n * n, lifetime: 10000000n * n, maxOpen: 2 });
const cases = {
  oneAsset: [ac(A, 1n)],
  twoAssetsAscending: [ac(A, 1n), ac(B, 2n)],
  twoAssetsDescending: [ac(B, 2n), ac(A, 1n)],
  duplicateAsset: [ac(A, 1n), ac(A, 1n)],
  noAssets: [],
};
slip.spec = {};
for (const [k, assets] of Object.entries(cases)) {
  const c = { assets, period: 86400, expiresAt: 1702592000, mayDelegate: false, list };
  const m = { ...msg, caps: c, signer: signer.address };
  slip.spec[k] = {
    assets: assets.map((a) => ({ ...a, perSpend: a.perSpend.toString(), perPeriod: a.perPeriod.toString(), lifetime: a.lifetime.toString() })),
    capsHash: hashStruct({ data: c, primaryType: "Caps", types: specTypes }),
    structHash: hashStruct({ data: m, primaryType: "SignedGrant", types: specTypes }),
    digest: hashTypedData({ domain, types: specTypes, primaryType: "SignedGrant", message: m }),
    signature: await signer.signTypedData({ domain, types: specTypes, primaryType: "SignedGrant", message: m }),
  };
}

const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const lowS = slip.deployed.signature.slice(2);
const HIGH_S = "0x" + lowS.slice(0, 64) + (N - BigInt("0x" + lowS.slice(64, 128))).toString(16).padStart(64, "0")
  + (lowS.slice(128) === "1b" ? "1c" : "1b");

const U128 = (2n ** 128n - 1n).toString();
const U32 = (2n ** 32n - 1n).toString();
const NOW = 1700000000;
const AGENT = "0x11976a75872da8c70ba48aecbcd24d1a41b524d1ec9d0143ee818b3a0000bdcc";
const AGENT_ID = BigInt(AGENT);

const abi = [
  "ModuleNotEnabled", "NoGrant", "CommitmentOpen", "AmountTooLarge", "ListGasTooLow", "ApprovalPending", "BalanceBelowFee",
].map((name) => ({ type: "error", name, inputs: [] })).concat(
  ["Paused", "GrantClosed", "Expired", "OverPerSpend", "OverPerPeriod", "OverLifetime", "TooManyOpen", "CounterpartyNotAllowed"]
    .map((name) => ({ type: "error", name, inputs: [{ type: "uint256", name: "grant" }] })),
);
const err = (name, grant) => {
  const args = grant === undefined ? undefined : [grant === "root" ? 1n : AGENT_ID];
  return {
    result: "revert",
    error: grant === undefined ? `${name}()` : `${name}(${grant} grant)`,
    revertData: encodeErrorResult({ abi, errorName: name, args }),
  };
};

const rootCaps = () => ({ perSpend: U128, perPeriod: U128, lifetime: U128, maxOpen: U32, period: "86400", expiresAt: "0", mayDelegate: true, list: "none" });
const agentCaps = () => ({ perSpend: "1000000", perPeriod: "3000000", lifetime: "5000000", maxOpen: "2", period: "86400", expiresAt: "0", mayDelegate: true, list: "none" });
const c = (i) => keccak256(toHex(`before ${i}`));
const CHARGE = keccak256(toHex("charge"));
const b = (i, amount, extra = {}) => ({ amount: String(amount), commitment: c(i), pull: true, end: false, warpAfter: "0", ...extra });
const ZERO = "0x" + "0".repeat(64);

function v(name, check, rule, conformance, opts, expect) {
  const r = { ...rootCaps(), ...(opts.root ?? {}) };
  const a = { ...agentCaps(), ...(opts.agent ?? {}) };
  let t = NOW;
  const before = (opts.before ?? []).map((x) => {
    const y = { amount: x.amount, counterparty: ZERO, commitment: x.commitment, nonce: x.commitment, validBefore: String(t + 3600), pull: x.pull, end: x.end, warpAfter: x.warpAfter };
    t += Number(x.warpAfter);
    return y;
  });
  const commitment = opts.commitment ?? CHARGE;
  return {
    name, check, rule, conformance,
    feeBps: String(opts.feeBps ?? 0),
    balance: String(opts.balance ?? 1000000000),
    moduleEnabled: opts.moduleEnabled ?? true,
    rootCaps: r, rootState: opts.rootState ?? "open",
    agentCaps: a, agentState: opts.agentState ?? "open",
    before,
    charge: {
      caller: opts.caller ?? "module",
      controller: opts.controller ?? "agent",
      amount: String(opts.amount ?? 1000000),
      counterparty: "0x00000000000000000000000000000000000000000000000000000000c0ffee00",
      commitment,
      nonce: commitment,
      validBefore: String(t + 3600),
      gas: String(opts.gas ?? 0),
    },
    expect,
  };
}
const ok = (agent, root, feeOwed = "0") => ({ result: "ok", after: { agent, root: root ?? agent, feeOwed } });
const n = (spent, inPeriod, open) => ({ spent: String(spent), inPeriod: String(inPeriod), open: String(open) });

const charges = [
  v("lands one unit under the per-payment cap", "(passes)", "7.2, 7.3", "C4", { amount: 999999 }, ok(n(999999, 999999, 1))),
  v("lands at the per-payment cap with no fee", "(passes)", "7.2", "C4", {}, ok(n(1000000, 1000000, 1))),
  v("caller is not an enabled module", "Module", "7.2, 9.1", "C3", { caller: "stranger" }, err("ModuleNotEnabled")),
  v("module was disabled", "Module", "7.2, 9.1", "C30", { moduleEnabled: false }, err("ModuleNotEnabled")),
  v("controller holds no grant", "Standing", "7.2", "C3", { controller: "stranger" }, err("NoGrant")),
  v("controller's grant is closed", "Standing", "7.2, 6.4.4", "C5", { agentState: "closed" }, err("NoGrant")),
  v("commitment is already open", "Commitment", "7.2", "C3", { before: [b(0, 1)], commitment: c(0) }, err("CommitmentOpen")),
  v("amount does not fit 128 bits", "Amount", "7.2, 11.1", "C3", { amount: 2n ** 128n }, err("AmountTooLarge")),
  v("amount with its fee does not fit 128 bits", "Amount", "7.2, 7.5.2", "C3",
    { feeBps: 100, amount: 2n ** 128n - 1n, agent: { perSpend: U128, perPeriod: U128, lifetime: U128 } }, err("OverPerSpend", "agent")),
  v("agent grant paused", "State", "7.2", "C5", { agentState: "paused" }, err("Paused", "agent")),
  v("root grant paused", "State", "7.2", "C5", { rootState: "paused" }, err("Paused", "root")),
  v("root grant closed", "State", "7.2, 6.4.4", "C5", { rootState: "closed" }, err("GrantClosed", "root")),
  v("agent grant expires at the charge's instant", "State", "7.2, 6.1", "C5", { agent: { expiresAt: String(NOW) } }, err("Expired", "agent")),
  v("agent grant expires one second after the charge", "(passes)", "7.2, 6.1", "C5", { agent: { expiresAt: String(NOW + 1) } }, ok(n(1000000, 1000000, 1))),
  v("root grant expired", "State", "7.2", "C5", { root: { expiresAt: String(NOW) } }, err("Expired", "root")),
  v("one unit over the agent's per-payment cap", "Per payment", "7.2", "C3", { amount: 1000001 }, err("OverPerSpend", "agent")),
  v("agent wider than root: root's per-payment cap binds", "Per payment", "3.2, 6.2.3, 7.2", "C2",
    { root: { perSpend: "500000" }, amount: 600000 }, err("OverPerSpend", "root")),
  v("list answers yes", "(passes)", "6.5", "C6", { agent: { list: "yes" } }, ok(n(1000000, 1000000, 1))),
  v("list answers no", "List", "6.5.2", "C6", { agent: { list: "no" } }, err("CounterpartyNotAllowed", "agent")),
  v("list reverts", "List", "6.5.2", "C6", { agent: { list: "revert" } }, err("CounterpartyNotAllowed", "agent")),
  v("list address has no code", "List", "6.5.2", "C6", { agent: { list: "noCode" } }, err("CounterpartyNotAllowed", "agent")),
  v("list answers the selector in 64 bytes", "List", "6.5.2, 11.1", "C6", { agent: { list: "longAnswer" } }, err("CounterpartyNotAllowed", "agent")),
  v("list runs out of its gas budget", "List", "6.5.2", "C6", { agent: { list: "burn" } }, err("CounterpartyNotAllowed", "agent")),
  v("root's list answers no", "List", "6.5.1", "C6", { root: { list: "no" } }, err("CounterpartyNotAllowed", "root")),
  v("too little gas to give the list its whole budget", "List", "6.5.3, 11.1", "C6",
    { agent: { list: "yes" }, gas: 35000 }, err("ListGasTooLow")),
  v("one more open commitment than maxOpen", "Open", "7.2", "C3", { agent: { maxOpen: "1" }, before: [b(0, 1)] }, err("TooManyOpen", "agent")),
  v("an ended commitment frees its open slot", "(passes)", "7.4.2", "C11",
    { agent: { maxOpen: "1" }, before: [b(0, 1, { end: true })] }, ok(n(1000001, 1000001, 1))),
  v("one unit over the agent's period sum", "Period", "7.2", "C3", { agent: { maxOpen: "10" }, before: [b(0, 1000000), b(1, 1000000), b(2, 1000000)], amount: 1 }, err("OverPerPeriod", "agent")),
  v("the next period starts at 0", "(passes)", "6.1, 7.2", "C4",
    { agent: { maxOpen: "10" }, before: [b(0, 1000000), b(1, 1000000), b(2, 1000000, { warpAfter: "86400" })] },
    ok(n(4000000, 1000000, 4))),
  v("agent wider than root: root's period sum binds", "Period", "3.2, 7.2", "C2",
    { root: { perPeriod: "1500000" }, before: [b(0, 1000000)], amount: 600000 }, err("OverPerPeriod", "root")),
  v("one unit over the agent's total", "Total", "7.2", "C3", { agent: { lifetime: "1500000" }, before: [b(0, 1000000)], amount: 500001 }, err("OverLifetime", "agent")),
  v("agent wider than root: root's total binds", "Total", "3.2, 7.2", "C2",
    { root: { lifetime: "1500000" }, before: [b(0, 1000000)], amount: 600000 }, err("OverLifetime", "root")),
  v("ending a commitment gives no spend back", "Total", "7.4.3", "C11",
    { agent: { lifetime: "1500000" }, before: [b(0, 1000000, { end: true })], amount: 600000 }, err("OverLifetime", "agent")),
  v("at the per-payment cap with its fee: lands when the fee fits", "(passes)", "7.2, 7.5.2", "C4",
    { feeBps: 100, agent: { perSpend: "1010000" } }, ok(n(1010000, 1010000, 1), undefined, "10000")),
  v("at the per-payment cap with its fee: refused when the fee does not fit", "Per payment", "7.2, 7.5.2", "C4",
    { feeBps: 100 }, err("OverPerSpend", "agent")),
  v("the fee rounds down", "(passes)", "7.5.2", "C4", { feeBps: 100, amount: 99 }, ok(n(99, 99, 1))),
  v("an earlier payment of this transaction is not yet taken", "Pending", "7.2", "C3",
    { feeBps: 100, before: [b(0, 1000, { pull: false })] }, err("ApprovalPending")),
  v("an earlier payment of this transaction was taken", "(passes)", "7.2", "C3",
    { feeBps: 100, agent: { perSpend: "1010000" }, before: [b(0, 1000)] }, ok(n(1011010, 1011010, 2), undefined, "10010")),
  v("an untaken earlier payment with no fee", "(passes)", "7.2", "C3",
    { before: [b(0, 1000, { pull: false })] }, ok(n(1001000, 1001000, 2))),
  v("balance does not cover the amount and its fee", "Fee cover", "7.2, 7.5.4", "C3",
    { feeBps: 100, agent: { perSpend: "1010000" }, balance: 1000000 }, err("BalanceBelowFee")),
  v("balance covers the amount and its fee exactly", "(passes)", "7.2, 7.5.4", "C3",
    { feeBps: 100, agent: { perSpend: "1010000" }, balance: 1010000 }, ok(n(1010000, 1010000, 1), undefined, "10000")),
];

const d = slip.deployed;
const deployedMsg = {
  parent: "1", controller: slip.controller,
  caps: { perSpend: "1000000", perPeriod: "3000000", lifetime: "10000000", maxOpen: "2", period: "86400", expiresAt: "1702592000", mayDelegate: false, list: "0x000000000000000000000000000000000000115f" },
  salt: "0x0000000000000000000000000000000000000000000000000000000000000001", deadline: "1700003600", note: "0x6e6f7465",
};
const out = {
  about: "EVM test vectors for vault.md (crow-spec, tag vault-v0.10003): the slip type's EIP-712 hashing and the charge checks of 7.2. vault/docs/spec-map.md explains each field. Generated with viem, an encoder independent of the Solidity test that replays them (vault/test/Vectors.t.sol).",
  spec: "vault-v0.10003",
  world: {
    chainId: "31337",
    now: String(NOW),
    principalKey: "0x" + "0A11CE5".padStart(64, "0"),
    principal: slip.signer,
    agentKey: "0x" + "5AB".padStart(64, "0"),
    agent: slip.controller,
    agentSalt: "0x" + "0".repeat(64),
    agentGrant: AGENT,
    root: "1",
    module: "the caller of every charge; it is also its own pinned payee and takes each payment with ERC-3009 receiveWithAuthorization",
  },
  slips: {
    domain: { name: "Crest", version: "1", chainId: "31337", verifyingContract: "0x5100000000000000000000000000000000000051" },
    deployed: {
      about: "The slip type Crow's deployed CrestVault checks: one asset, no signer field. It predates vault.md v0.10002 and does not follow 11.1.",
      typeString: "SignedGrant(uint256 parent,address controller,Caps caps,bytes32 salt,uint40 deadline,bytes note)Caps(uint128 perSpend,uint128 perPeriod,uint128 lifetime,uint32 maxOpen,uint32 period,uint40 expiresAt,bool mayDelegate,address list)",
      message: deployedMsg,
      signerKey: "0x" + "0A11CE5".padStart(64, "0"),
      signer: slip.signer,
      domainSeparator: d.domainSeparator,
      capsHash: d.capsHash,
      structHash: d.structHash,
      digest: d.digest,
      grantId: d.grantId,
      cases: [
        { name: "lands for its signer", signature: d.signature, submitAt: "1700000000", expect: { result: "ok", grantId: d.grantId } },
        { name: "lands at its deadline", signature: d.signature, submitAt: "1700003600", expect: { result: "ok", grantId: d.grantId } },
        { name: "refused one second after its deadline", signature: d.signature, submitAt: "1700003601", expect: { result: "revert", error: "SignedGrantExpired()", revertData: "0x" + keccak256(toHex("SignedGrantExpired()")).slice(2, 10) } },
        { name: "refused with a high s", signature: HIGH_S, submitAt: "1700000000", expect: { result: "revert", error: "BadGrantSignature()", revertData: "0x" + keccak256(toHex("BadGrantSignature()")).slice(2, 10) } },
        { name: "signed for chain 1: recovers another account, which has no authority", signature: d.signatureChain1, submitAt: "1700000000", expect: { result: "revert", error: "NotAuthorized()", revertData: "0x" + keccak256(toHex("NotAuthorized()")).slice(2, 10) } },
      ],
    },
    spec: {
      about: "The slip type of vault.md 11.1. Crow's deployed CrestVault does not implement it yet; the test checks these against an encoder written from the spec text, not against the contract.",
      typeString: "SignedGrant(uint256 parent,address controller,Caps caps,bytes32 salt,uint40 deadline,bytes note,address signer)AssetCaps(address asset,uint128 perSpend,uint128 perPeriod,uint128 lifetime,uint32 maxOpen)Caps(AssetCaps[] assets,uint32 period,uint40 expiresAt,bool mayDelegate,address list)",
      message: { ...deployedMsg, caps: { period: "86400", expiresAt: "1702592000", mayDelegate: false, list: deployedMsg.caps.list }, signer: slip.signer },
      signerKey: "0x" + "0A11CE5".padStart(64, "0"),
      cases: Object.entries(slip.spec).map(([name, s]) => ({
        name,
        assets: s.assets.map((a) => ({ ...a, maxOpen: String(a.maxOpen) })),
        capsHash: s.capsHash, structHash: s.structHash, digest: s.digest, signature: s.signature,
        expect: name === "twoAssetsDescending" ? "refuse: assets not in strictly ascending order (11.1)"
          : name === "duplicateAsset" ? "refuse: an asset named twice (6.1, 8.3.9)"
          : name === "noAssets" ? "land: caps that name no asset spend nothing (6.1)"
          : "land",
      })),
    },
  },
  charges,
};
console.log(JSON.stringify(out, null, 2));

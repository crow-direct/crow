import nacl from 'tweetnacl';
import { encodeAbiParameters, getAddress, hashStruct, hashTypedData, isAddress, keccak256, parseAbiParameters, recoverTypedDataAddress, toBytes, type Hex } from 'viem';
import { asReceived } from './answers.ts';
import { SEPOLIA, type DeploymentFile } from './deployments.ts';
import { TERMS_BODIES, TERMS_DEFS, URI } from './terms-schema.ts';

export type Domain = { name: 'Holdback'; version: string; chainId: number; verifyingContract: Hex };
export const PAST_VERSION = '0.8';
export const SIMCHAIN_DOMAIN: Domain = { name: 'Holdback', version: '0.9', chainId: 31337, verifyingContract: '0x00000000000000000000000000000000484f4c44' };
/** The local chain's ID (anvil and SimChain). Pins from the environment hold for it only (R17 item 6). */
export const LOCAL_CHAIN_ID = 31337;
const SIM_TOKEN = { id: 'tUSD', symbol: 'tUSD', decimals: 6 };
const printableText = (x: unknown, n = 60) => String(x).replace(/[^\x20-\x7e]/g, '?').slice(0, n);
export const configuredDomain = (): Domain => {
  const chainId = process.env['HOLDBACK_CHAIN_ID'];
  if (chainId && chainId !== String(LOCAL_CHAIN_ID)) throw new Refusal(`HOLDBACK_CHAIN_ID is ${printableText(chainId, 20)}: pins from the environment hold for the local chain (${LOCAL_CHAIN_ID}) only, and Sepolia is built in. Unset HOLDBACK_CHAIN_ID`);
  const contract = process.env['HOLDBACK_VERIFYING_CONTRACT'];
  if (contract && !/^0x[0-9a-fA-F]{40}$/.test(contract)) throw new Refusal(`HOLDBACK_VERIFYING_CONTRACT is ${printableText(contract)}, not an address`);
  return { ...SIMCHAIN_DOMAIN, ...(contract ? { verifyingContract: contract as Hex } : {}) };
};

export type ChainPin = {
  tokenDomain: { name: string; version: string; chainId: number; verifyingContract: Hex };
  escrow: Hex;
  collector: Hex;
  rules: Hex;
  expiryMarginSec: number;
  explorer?: string;
};
export type Pin = { domain: Domain; token: { id: string; symbol: string; decimals: number }; chain?: ChainPin; unpinned?: true };

export function pinOf(d: DeploymentFile, explorer?: string): Pin {
  const lc = (a: string) => a.toLowerCase() as Hex;
  return {
    domain: { name: 'Holdback', version: '0.9', chainId: d.chainId, verifyingContract: lc(d.rules) },
    token: { id: lc(d.token.address), symbol: d.token.symbol, decimals: d.token.decimals },
    chain: {
      tokenDomain: { name: d.token.name, version: d.token.version, chainId: d.chainId, verifyingContract: lc(d.token.address) },
      escrow: lc(d.escrow), collector: lc(d.erc3009Collector), rules: lc(d.rules), expiryMarginSec: d.expiryMarginSec ?? 86_400,
      ...(explorer ? { explorer } : {}),
    },
  };
}

/**
 * A deployment from HOLDBACK_DEPLOYMENT. Any deployment on the local chain; on any other chain, only the built-in one
 * (null: already pinned), or an earlier deployment on the built-in chain for a read-only check, which reports it as unpinned.
 */
export function envDeploymentPin(d: DeploymentFile, o: { readOnly?: boolean } = {}): Pin | null {
  const pin = pinOf(d);
  if (typeof d.chainId === 'number' && d.chainId === LOCAL_CHAIN_ID) return pin;
  const builtIn = SEPOLIA ? pinOf(SEPOLIA) : null;
  if (builtIn && jcs(pin) === jcs(builtIn)) return null;
  if (o.readOnly && builtIn && pin.domain.chainId === builtIn.domain.chainId) return { ...pin, unpinned: true };
  throw new Refusal(`HOLDBACK_DEPLOYMENT names chain ${printableText(d.chainId, 20)} and rules contract ${printableText(d.rules)}, not the built-in Sepolia deployment: pins from the environment hold for the local chain (${LOCAL_CHAIN_ID}) only. Unset HOLDBACK_DEPLOYMENT`);
}

/** The pins a tool accepts: SimChain's (or a local one from the environment), the built-in Sepolia deployment, and a local deployment from HOLDBACK_DEPLOYMENT. */
const deploymentIn = (text: string): DeploymentFile => {
  try {
    return JSON.parse(text) as DeploymentFile;
  } catch {
    throw new Refusal('HOLDBACK_DEPLOYMENT is not JSON: set it to the text of a deployment file');
  }
};

export function knownPins(o: { readOnly?: boolean } = {}): Pin[] {
  const env = process.env['HOLDBACK_DEPLOYMENT'];
  const fromEnv = env ? envDeploymentPin(deploymentIn(env), o) : null;
  const pins: Pin[] = [
    { domain: configuredDomain(), token: { ...SIM_TOKEN } },
    ...(SEPOLIA ? [pinOf(SEPOLIA, 'https://sepolia.etherscan.io')] : []),
    ...(fromEnv ? [fromEnv] : []),
  ];
  const past = pins.filter((p) => p.chain).map((p) => ({ ...p, domain: { ...p.domain, version: PAST_VERSION } }));
  return o.readOnly ? [...pins, ...past] : pins;
}

export function domainKey(d: unknown): string {
  const contract = (d as { verifyingContract?: unknown } | null | undefined)?.verifyingContract;
  return jcs(typeof contract === 'string' ? { ...(d as object), verifyingContract: contract.toLowerCase() } : (d ?? null));
}

export function servedDomain(d: unknown, pins: readonly Pin[] = []): string {
  if (typeof d !== 'object' || d === null || Array.isArray(d)) return 'a malformed EIP-712 domain';
  const { chainId, verifyingContract } = d as { chainId?: unknown; verifyingContract?: unknown };
  const chain = Number.isSafeInteger(chainId) && (chainId as number) > 0 ? `chain ID ${chainId as number}` : 'a malformed chain ID';
  const contract = typeof verifyingContract === 'string' && /^0x[0-9a-fA-F]{40}$/.test(verifyingContract) ? verifyingContract.toLowerCase() : null;
  const near = pins.some((p) => p.domain.chainId === chainId && p.domain.verifyingContract.toLowerCase() === contract);
  return `an EIP-712 domain with ${chain} and ${contract === null ? 'a malformed contract address' : `contract ${contract}`}${near ? ', whose name, version or another field is not the pinned one' : ''}`;
}

/**
 * Refuses a pin the operators' reported settlement contradicts. A pin with no chain (SimChain's) holds only where they
 * report SimChain or the local chain, never a live chain or nothing; a chain pin never where they report SimChain or
 * another chain ID.
 */
export function checkServedSettlement(pin: Pin, settlement: unknown): void {
  const s = (settlement ?? null) as { kind?: unknown; chainId?: unknown } | null;
  const reported = s?.kind === 'sim' ? 'SimChain' : s?.kind === 'chain' ? (/^[1-9][0-9]{0,15}$/.test(typeof s.chainId === 'number' || typeof s.chainId === 'string' ? String(s.chainId) : '') ? `chain ${String(s.chainId)}` : 'a malformed chain ID') : 'no settlement';
  if (!pin.chain) {
    if (s?.kind === 'sim' || (s?.kind === 'chain' && Number(s.chainId) === LOCAL_CHAIN_ID)) return;
    throw new Refusal(`refusing to sign: the operators serve the SimChain domain and report ${reported}. The SimChain pin holds only where they report SimChain or the local chain (${LOCAL_CHAIN_ID})`);
  }
  if (s?.kind === 'sim' || (s?.kind === 'chain' && Number(s.chainId) !== pin.domain.chainId)) throw new Refusal(`refusing to sign: the operators serve the domain on chain ${pin.domain.chainId} and report ${reported}`);
}

const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';
export function moneyAddressWarnings(role: 'payment' | 'payout', address: string, pin: Pin, adjudicators?: { primary: string; fallback: string; appeal: string }): string[] {
  const a = address.toLowerCase();
  const out: string[] = [];
  const effect = role === 'payout' ? 'payments to the seller would be stranded there' : 'no signature can fund this deal';
  if (a === `0x${'0'.repeat(40)}`) out.push(`Warning: the ${role} address is the zero address: ${role === 'payout' ? 'payments to the seller would be lost or would revert, depending on the token' : effect}.`);
  const c = pin.chain;
  const deployment: Array<[string, string]> = c ? [['rules contract', c.rules], ['escrow', c.escrow], ['collector', c.collector], ['token', c.tokenDomain.verifyingContract]] : [];
  for (const [name, at] of deployment) if (at.toLowerCase() === a) out.push(`Warning: the ${role} address is this deployment's ${name}: ${effect}.`);
  if (a === MULTICALL3) out.push(`Warning: the ${role} address is Multicall3: ${role === 'payout' ? "anyone could take the seller's payment" : effect}.`);
  for (const [r, at] of Object.entries(adjudicators ?? {})) if (String(at).toLowerCase() === a) out.push(`Warning: the ${role} address is the deal's ${r} adjudicator: the adjudicator that decides would receive the price on one of its two outcomes.`);
  return out;
}

const ERC3009 = ['from:address', 'to:address', 'value:uint256', 'validAfter:uint256', 'validBefore:uint256', 'nonce:bytes32'].map((s) => ({ name: s.split(':')[0]!, type: s.split(':')[1]! }));
export const ERC3009_TYPES = { ReceiveWithAuthorization: ERC3009, TransferWithAuthorization: ERC3009 };
const ZERO_ADDRESS: Hex = `0x${'0'.repeat(40)}`;
const PAYMENT_INFO_TYPEHASH = keccak256(toBytes('PaymentInfo(address operator,address payer,address receiver,address token,uint120 maxAmount,uint48 preApprovalExpiry,uint48 authorizationExpiry,uint48 refundExpiry,uint16 minFeeBps,uint16 maxFeeBps,address feeReceiver,uint256 salt)'));

export function fundingNonceOf(t: J, id: Hex, c: ChainPin): Hex {
  const total = BigInt(t.price.amount) + BigInt(t.adjudication.fee.amount);
  const expiry = Number(secs(t.timing.fallbackBy)) + Number(t.timing.appealDecideSec) + (t.schemaVersion === PAST_VERSION ? 0 : Number(t.timing.rejectGraceSec)) + c.expiryMarginSec;
  const inner = keccak256(
    encodeAbiParameters(parseAbiParameters('bytes32, address, address, address, address, uint120, uint48, uint48, uint48, uint16, uint16, address, uint256'), [
      PAYMENT_INFO_TYPEHASH, c.rules, ZERO_ADDRESS, t.sellerPayoutAddress, t.price.token, total, Number(secs(t.timing.fundBy)), expiry, expiry, 0, 10_000, ZERO_ADDRESS, BigInt(id),
    ]),
  );
  return keccak256(encodeAbiParameters(parseAbiParameters('uint256, address, bytes32'), [BigInt(c.tokenDomain.chainId), c.escrow, inner]));
}
export const operatorFeeNonceOf = (id: Hex): Hex => keccak256(encodeAbiParameters(parseAbiParameters('bytes32, string'), [id, 'operator_fee']));
const erc3009Typed = (primaryType: string, c: ChainPin, m: J): J => ({
  domain: c.tokenDomain,
  types: { [primaryType]: ERC3009 },
  primaryType,
  message: { ...m, value: BigInt(m.value), validAfter: BigInt(m.validAfter), validBefore: BigInt(m.validBefore) },
});

const f = (name: string, type: string) => ({ name, type });
const exp = [f('nonce', 'bytes32'), f('expiresAt', 'uint64')];
export const TYPES = {
  TokenAmount: [f('token', 'string'), f('amount', 'uint256')],
  Adjudication: [f('adjudicator', 'address'), f('fallbackAdjudicator', 'address'), f('appealAdjudicator', 'address'), f('policyId', 'string'), f('fee', 'TokenAmount'), f('registryHash', 'bytes32'), f('policyHash', 'bytes32')],
  Timing: [...['offerExpiresAt', 'fundBy', 'deliverBy', 'judgeBy', 'fallbackBy', 'appealWindowSec', 'appealDecideSec', 'rejectGraceSec'].map((n) => f(n, 'uint64')), f('maxSubmissions', 'uint8'), ...['disputeBy', 'disputeJudgeSec', 'disputeFallbackSec'].map((n) => f(n, 'uint64'))],
  Settlement: [f('mode', 'string'), f('token', 'string'), f('release', 'string')],
  Remedy: [f('onReject', 'string')],
  Disclosure: [f('level', 'string')],
  CommitmentTerms: [f('schemaVersion', 'string'), f('clubId', 'string'), f('rulebookHash', 'bytes32'), f('buyer', 'address'), f('seller', 'address'), f('buyerPaymentAddress', 'address'), f('sellerPayoutAddress', 'address'), f('deliverableHash', 'bytes32'), f('acceptanceHash', 'bytes32'), f('price', 'TokenAmount'), f('adjudication', 'Adjudication'), f('timing', 'Timing'), f('settlement', 'Settlement'), f('remedy', 'Remedy'), f('disclosure', 'Disclosure'), f('buyerEncryptionPublicKey', 'string'), f('nonce', 'bytes32'), f('createdAt', 'uint64')],
  Agree: [f('commitmentId', 'bytes32'), f('buyer', 'address'), ...exp],
  FundingAuthorization: [f('scheme', 'string'), f('commitmentId', 'bytes32'), f('from', 'address'), f('value', 'uint256'), f('token', 'string'), f('validAfter', 'uint64'), f('validBefore', 'uint64'), ...exp],
  TransferAuthorization: [f('scheme', 'string'), f('purpose', 'string'), f('commitmentId', 'bytes32'), f('from', 'address'), f('to', 'address'), f('value', 'uint256'), f('token', 'string'), f('validAfter', 'uint64'), f('validBefore', 'uint64'), ...exp],
  EarlyAccept: [f('commitmentId', 'bytes32'), f('buyer', 'address'), f('attempt', 'uint8'), f('deliveryHash', 'bytes32'), f('afterReject', 'bool'), ...exp],
  Ciphertext: [f('uri', 'string'), f('sha256', 'string'), f('bytes', 'uint64'), f('cipher', 'string')],
  KeyUnlock: [f('kind', 'string'), f('round', 'uint64')],
  EncryptedKey: [f('recipient', 'address'), f('scheme', 'string'), f('ciphertext', 'string'), f('unlock', 'KeyUnlock')],
  Delivery: [f('commitmentId', 'bytes32'), f('attempt', 'uint8'), f('ciphertext', 'Ciphertext'), f('plaintextSha256', 'string'), f('plaintextMime', 'string'), f('encryptedKeys', 'EncryptedKey[]'), f('buyerSealedKeyHash', 'bytes32'), f('proofs', 'bytes[]'), f('submittedAt', 'uint64')],
  // SimChain only: a party appeal, which the full protocol keeps and phase one cuts (ADR-0031 section 8).
  Appeal: [f('commitmentId', 'bytes32'), f('appellant', 'string'), f('appellantAddress', 'address'), f('grounds', 'string'), f('bond', 'TokenAmount'), f('filedAt', 'uint64')],
  Payout: [f('to', 'address'), f('amount', 'TokenAmount')],
  MutualSettlement: [f('commitmentId', 'bytes32'), f('hasDelivery', 'bool'), f('deliveryHash', 'bytes32'), f('payouts', 'Payout[]'), f('releaseKey', 'bool'), f('afterReject', 'bool'), ...exp],
  Scope: [f('roles', 'string[]'), f('maxPerCommitment', 'TokenAmount'), f('maxDaily', 'TokenAmount'), f('hasCategories', 'bool'), f('categories', 'string[]'), f('expiresAt', 'uint64')],
  ReadToken: [f('viewer', 'address'), f('commitmentId', 'bytes32'), f('hasAudience', 'bool'), f('audience', 'address'), ...exp],
  Delegation: [f('principal', 'address'), f('agent', 'address'), f('dealKey', 'address'), f('dealEncryptionKey', 'string'), f('clubId', 'string'), f('scope', 'Scope'), ...exp],
  Publish: [f('commitmentId', 'bytes32'), f('level', 'string'), ...exp],
  AdjudicatorAcceptance: [f('commitmentId', 'bytes32'), f('adjudicator', 'address'), f('seedCommitment', 'bytes32'), f('policyHash', 'bytes32'), f('registryHash', 'bytes32'), f('fee', 'TokenAmount'), f('bondReserved', 'TokenAmount'), ...exp],
  SealedKey: [f('scheme', 'string'), f('ciphertext', 'string')],
  Beacon: [f('source', 'string'), f('round', 'uint64'), f('value', 'bytes32'), f('signature', 'bytes')],
  Decision: [
    f('commitmentId', 'bytes32'), f('attempt', 'uint8'), f('deliveryHash', 'bytes32'), f('adjudicator', 'address'), f('role', 'string'), f('outcome', 'string'), f('seed', 'bytes32'), f('policyHash', 'bytes32'), f('registryHash', 'bytes32'),
    f('judgmentRecordHash', 'bytes32'), f('keyForBuyer', 'SealedKey'), f('appealGround', 'string'), f('beacon', 'Beacon'), f('encryptedKeys', 'EncryptedKey[]'), ...exp,
  ],
  AdjudicatorRegistration: [f('adjudicator', 'address'), f('encryptionPublicKey', 'string'), f('keyId', 'string'), f('policyHash', 'bytes32'), f('registryHash', 'bytes32'), f('fee', 'TokenAmount'), f('poolTermsHash', 'bytes32'), f('bodyHash', 'bytes32'), f('issuedAt', 'uint64'), ...exp],
};
const without = (type: 'Timing' | 'EarlyAccept' | 'MutualSettlement' | 'Settlement' | 'Delivery', ...fields: string[]) => TYPES[type].filter((x) => !fields.includes(x.name));
const PAST_TYPES = { ...TYPES, Timing: without('Timing', 'rejectGraceSec'), EarlyAccept: without('EarlyAccept', 'afterReject'), MutualSettlement: without('MutualSettlement', 'afterReject'), Settlement: without('Settlement', 'release'), Delivery: without('Delivery', 'buyerSealedKeyHash', 'proofs') };
const DEFAULT_TIMING: Record<string, number> = { offerExpiresInSec: 900, fundWithinSec: 1800, deliverWithinSec: 86_400, judgeWithinSec: 300, fallbackWithinSec: 300, appealWindowSec: 0, appealDecideSec: 300, rejectGraceSec: 0 };

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
export class Refusal extends Error {}
const refuse = (why: string): never => {
  throw new Refusal(`refusing to sign: ${why}`);
};
export const jcs = (v: J): string =>
  Array.isArray(v) ? `[${v.map(jcs).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${jcs(v[k])}`).join(',')}}` : JSON.stringify(v);
export const jcsHash = (v: J): Hex => keccak256(toBytes(jcs(asReceived(v))));
const lower = (v: J): J => (typeof v === 'string' && /^0x[0-9a-fA-F]+$/.test(v) ? v.toLowerCase() : Array.isArray(v) ? v.map(lower) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, lower(x)])) : v);
const secs = (ts: string) => BigInt(Date.parse(ts) / 1000);
const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
const amt = (a: J) => ({ token: a.token, amount: BigInt(a.amount) });
const HEX32 = /^0x[0-9a-fA-F]{64}$/;
export const freshNonce = (): Hex => `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')}`;
const own = (mine: J, theirs: J, name: string) =>
  typeof mine !== 'string' || !HEX32.test(mine) ? refuse(`generate ${name} yourself (32 random bytes) and send it with the prepare request`) : String(theirs).toLowerCase() === mine.toLowerCase() ? mine : refuse(`${name} is not the one you sent`);
export const CREATED_AT_BAND = { behindSec: 600, aheadSec: 60 } as const;
const nearTo = (now: number) => (ts: J, behind: number, ahead: number, name: string) => {
  const d = (Date.parse(ts) - now) / 1000;
  return typeof ts === 'string' && d >= -behind && d <= ahead ? ts : refuse(`${name} ${ts} is not within the expected window around settlement time`);
};
// SimChain only (ADR-0031 section 8): phase one has no party appeal and no bond, and a chain's operators refuse one at prepare.
export const appealBondOf = (price: J, rateBps: number): string => ((BigInt(price.amount) * BigInt(rateBps) + 9_999n) / 10_000n).toString();
const DEC = /^(0|[1-9][0-9]{0,77})$/;
export const operatorFeeOf = (price: J, s: J): bigint => {
  if (!s || !/^0x[0-9a-fA-F]{40}$/.test(s.to) || !Number.isSafeInteger(s.bps) || s.bps < 0 || s.bps > 10_000 || !DEC.test(s.min) || !(s.max === null || DEC.test(s.max)) || s.refundable !== false || s.appliesAt !== 'agree-and-fund') {
    return refuse('the operator fee schedule is malformed; read fees.operator from at least two operators');
  }
  if (price.token !== s.token) return 0n;
  let fee = (BigInt(price.amount) * BigInt(s.bps) + 9_999n) / 10_000n;
  if (fee < BigInt(s.min)) fee = BigInt(s.min);
  if (s.max !== null && fee > BigInt(s.max)) fee = BigInt(s.max);
  return fee;
};

const termsMessage = (t: J) => ({
  ...t, deliverableHash: t.prunedTerms?.deliverableHash ?? t.privateTerms?.deliverable?.hash ?? jcsHash(t.deliverable), acceptanceHash: t.prunedTerms?.acceptanceHash ?? t.privateTerms?.acceptance?.hash ?? jcsHash(t.acceptance), price: amt(t.price), adjudication: { ...t.adjudication, fee: amt(t.adjudication.fee) }, createdAt: secs(t.createdAt),
  timing: { ...Object.fromEntries(['offerExpiresAt', 'fundBy', 'deliverBy', 'judgeBy', 'fallbackBy'].map((k) => [k, secs(t.timing[k])])), appealWindowSec: BigInt(t.timing.appealWindowSec), appealDecideSec: BigInt(t.timing.appealDecideSec), ...(t.schemaVersion === PAST_VERSION ? {} : { rejectGraceSec: BigInt(t.timing.rejectGraceSec) }), maxSubmissions: t.timing.maxSubmissions, disputeBy: 0n, disputeJudgeSec: 0n, disputeFallbackSec: 0n },
});
const typesOf = (primaryType: string, message: J) =>
  (primaryType === 'CommitmentTerms' && message.schemaVersion === PAST_VERSION) || (['EarlyAccept', 'MutualSettlement'].includes(primaryType) && message.afterReject === undefined) || (primaryType === 'Delivery' && message.buyerSealedKeyHash === undefined) ? PAST_TYPES : TYPES;
export const commitmentIdOf = (t: J): Hex => hashStruct({ types: typesOf('CommitmentTerms', asReceived(t)), primaryType: 'CommitmentTerms', data: termsMessage(asReceived(t)) });
export function servedTerms(served: J): { id: string; terms: J; signed: J; sellerSignature: unknown } {
  const whole = asReceived(served);
  const without = (x: J): J => Object.fromEntries(Object.entries(x ?? {}).filter(([k]) => k !== 'id' && k !== 'signatures'));
  return { id: String(served?.id), terms: without(served), signed: without(whole), sellerSignature: whole?.signatures?.seller };
}
const ENCODE: Record<string, (m: J) => J> = {
  CommitmentTerms: termsMessage,
  Agree: (m) => ({ ...m, expiresAt: secs(m.expiresAt) }),
  FundingAuthorization: (m) => ({ ...m, value: BigInt(m.value), validAfter: secs(m.validAfter), validBefore: secs(m.validBefore), expiresAt: secs(m.expiresAt) }),
  TransferAuthorization: (m) => ({ ...m, value: BigInt(m.value), validAfter: secs(m.validAfter), validBefore: secs(m.validBefore), expiresAt: secs(m.expiresAt) }),
  EarlyAccept: (m) => ({ ...m, expiresAt: secs(m.expiresAt) }),
  Delivery: (m) => ({ ...m, ciphertext: { ...m.ciphertext, bytes: BigInt(m.ciphertext.bytes) }, encryptedKeys: m.encryptedKeys.map((k: J) => ({ ...k, unlock: { kind: '', round: 0n } })), submittedAt: secs(m.submittedAt) }),
  Appeal: (m) => ({ ...m, bond: amt(m.bond), filedAt: secs(m.filedAt) }),
  MutualSettlement: (m) => ({ ...m, hasDelivery: m.deliveryHash !== null, deliveryHash: m.deliveryHash ?? `0x${'0'.repeat(64)}`, payouts: m.payouts.map((p: J) => ({ to: p.to, amount: amt(p.amount) })), expiresAt: secs(m.expiresAt) }),
  ReadToken: (m) => ({ viewer: m.viewer, commitmentId: m.commitmentId, hasAudience: m.audience !== undefined, audience: m.audience ?? `0x${'0'.repeat(40)}`, nonce: m.nonce, expiresAt: secs(m.expiresAt) }),
  Delegation: (m) => ({
    ...m, nonce: m.nonce, expiresAt: secs(m.expiresAt),
    scope: { roles: m.scope.roles, maxPerCommitment: amt(m.scope.maxPerCommitment), maxDaily: amt(m.scope.maxDaily), hasCategories: m.scope.categories !== undefined, categories: m.scope.categories ?? [], expiresAt: secs(m.scope.expiresAt) },
  }),
  Publish: (m) => ({ commitmentId: m.commitmentId, level: m.level, nonce: m.nonce, expiresAt: secs(m.expiresAt) }),
};
export const typedOf = (primaryType: string, message: J, domain: Domain): J => ({ domain, types: typesOf(primaryType, asReceived(message)), primaryType, message: ENCODE[primaryType]!(asReceived(message)) });
const RECEIPT_TYPES = { Receipt: ['operator:address', 'eventSeq:uint64', 'eventHash:bytes32', 'hasCommitment:bool', 'commitmentId:bytes32'].map((x) => ({ name: x.split(':')[0]!, type: x.split(':')[1]! })) };
export const receiptSigner = (r: J, domain: Domain): Promise<string> =>
  recoverTypedDataAddress({ domain, types: RECEIPT_TYPES, primaryType: 'Receipt', message: { operator: r.operator, eventSeq: BigInt(r.eventSeq), eventHash: r.eventHash, hasCommitment: r.commitmentId !== undefined, commitmentId: r.commitmentId ?? `0x${'0'.repeat(64)}` }, signature: r.signature })
    .then((a) => a.toLowerCase())
    .catch(() => '');

export type Intent =
  | { kind: 'offer'; request: J; registration: { policy: J; policyHash: Hex; registry: { hash: Hex }; fee: { min: J } }; rulebookHash: Hex }
  | { kind: 'agree-and-fund'; terms: J; me: string; paymentAddress?: string; encryptionPublicKey: string; maxTotal: bigint; agreeNonce: Hex; fundingNonce: Hex; expectedPrice?: { token: string; amount: string }; expectedCommitmentId?: Hex; operatorFee?: { schedule: J; nonce: Hex } | undefined; chain?: ChainPin }
  | { kind: 'delivery'; terms: J; ciphertext: { uri: string; sha256: string; bytes: number }; plaintextSha256: string; encryptedKeys: J[] }
  | { kind: 'early-accept'; terms: J; nonce: Hex; deliveryHash: Hex; afterReject?: boolean }
  // SimChain only (ADR-0031 section 8): examples/e2e-scenarios-appeal.ts files party appeals on SimChain's full protocol.
  | { kind: 'appeal'; terms: J; me: string; grounds?: string; appealBondRateBps: number }
  | { kind: 'settlement'; terms: J; payouts: J[]; releaseKey: boolean; deliveryHash: Hex | null; nonce: Hex; delivery?: J; afterReject?: boolean };
const afterRejectOf = (terms: J, intent: { afterReject?: boolean }) => (terms.schemaVersion === PAST_VERSION ? {} : { afterReject: intent.afterReject ?? false });
type Plan = { path: string; body: J; slots: Array<{ slot: string; primaryType: string; signer: string; message: J; typed?: J }> };

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
export const isAddressText = (a: unknown): a is string => {
  if (typeof a !== 'string' || !ADDRESS.test(a)) return false;
  const hex = a.slice(2);
  return hex === hex.toLowerCase() || hex === hex.toUpperCase() || getAddress(a) === a;
};
const moneyAddress = (given: J, signer: string, field: string): string => {
  if (given === undefined || given === null) return signer.toLowerCase();
  return isAddressText(given) ? given.toLowerCase() : refuse(`${field} must be an address: 0x and 40 hex characters, with a valid checksum if in mixed case`);
};

export function publicOfferTerms(r: J, registration: { policy: J; policyHash: Hex; registry: { hash: Hex }; fee: { min: J } }, rulebookHash: Hex, createdAt: string, nonce: Hex): J {
  const reg = registration;
  if (jcsHash(reg.policy) !== reg.policyHash) refuse("the adjudicator's policyHash does not match its policy");
  const plus = (ts: string, s: number) => iso(Date.parse(ts) + s * 1000);
  const timing = { ...DEFAULT_TIMING, ...r.timing };
  const deliverBy = plus(createdAt, timing['deliverWithinSec']!), judgeBy = plus(deliverBy, timing['judgeWithinSec']!);
  return {
    schemaVersion: '0.9', clubId: r.clubId, rulebookHash, buyer: r.buyer.address.toLowerCase(), seller: r.seller.toLowerCase(),
    buyerPaymentAddress: moneyAddress(r.buyer.paymentAddress, r.buyer.address, 'buyer.paymentAddress'), sellerPayoutAddress: moneyAddress(r.sellerPayoutAddress, r.seller, 'sellerPayoutAddress'), deliverable: r.deliverable,
    acceptance: { deterministicChecks: r.checks ?? [], rubric: r.template === 'checks-only' ? { criteria: [], passThreshold: 0 } : r.rubric, ...(r.cureCap === undefined ? {} : { cureCap: r.cureCap }) }, price: r.price,
    adjudication: { adjudicator: r.adjudicators.primary, fallbackAdjudicator: r.adjudicators.fallback, appealAdjudicator: r.adjudicators.appeal, policyId: reg.policy.id, fee: r.fee ?? reg.fee.min, registryHash: reg.registry.hash, policyHash: reg.policyHash },
    timing: { offerExpiresAt: plus(createdAt, timing['offerExpiresInSec']!), fundBy: plus(createdAt, timing['fundWithinSec']!), deliverBy, judgeBy, fallbackBy: plus(judgeBy, timing['fallbackWithinSec']!), appealWindowSec: timing['appealWindowSec'], appealDecideSec: timing['appealDecideSec'], rejectGraceSec: timing['rejectGraceSec'], maxSubmissions: 1 },
    settlement: { mode: 'guaranteed_on_decision', token: r.price.token, release: r.release ?? 'on_decision_and_key' }, remedy: { onReject: 'full_refund' }, disclosure: { level: 'public' },
    buyerEncryptionPublicKey: r.buyer.encryptionPublicKey, nonce, createdAt,
  };
}

function expected(intent: Intent, op: J, now: number): Plan {
  const near = nearTo(now);
  if (intent.kind === 'offer') {
    const r = intent.request;
    const terms = publicOfferTerms(r, intent.registration, intent.rulebookHash, near(op.createdAt, CREATED_AT_BAND.behindSec, CREATED_AT_BAND.aheadSec, 'createdAt'), own(r.nonce, op.nonce, 'nonce') as Hex);
    return { path: '/v1/commitments', body: { ...terms, id: commitmentIdOf(terms), signatures: { seller: null } }, slots: [{ slot: 'signatures.seller', primaryType: 'CommitmentTerms', signer: terms.seller, message: terms }] };
  }
  const t = intent.terms, id = commitmentIdOf(t);
  if (intent.kind === 'agree-and-fund') {
    if (t.buyer.toLowerCase() !== intent.me.toLowerCase()) refuse('the terms name another buyer');
    if (t.buyerEncryptionPublicKey !== intent.encryptionPublicKey) refuse('the terms seal the work to a key you do not hold');
    const paying = (intent.paymentAddress ?? intent.me).toLowerCase();
    if (String(t.buyerPaymentAddress).toLowerCase() !== paying) refuse(`the terms name ${t.buyerPaymentAddress} as the payment address, not your ${paying}`);
    const want = intent.expectedPrice;
    if (want && (typeof want.token !== 'string' || typeof want.amount !== 'string' || !/^(0|[1-9][0-9]*)$/.test(want.amount))) refuse('expectedPrice must be {"token", "amount"} with amount in base units as a decimal string, e.g. "25000000"');
    if (want && (t.price.token !== want.token || t.price.amount !== want.amount)) refuse(`price ${t.price.amount} ${t.price.token} is not the ${want.amount} ${want.token} you agreed`);
    if (intent.expectedCommitmentId && id.toLowerCase() !== intent.expectedCommitmentId.toLowerCase()) refuse(`the terms you were sent are not the ones you expected (commitment ${id}, expected ${intent.expectedCommitmentId})`);
    const total = BigInt(t.price.amount) + BigInt(t.adjudication.fee.amount);
    const due = intent.operatorFee ? operatorFeeOf(t.price, intent.operatorFee.schedule) : 0n;
    const asked = op.operatorFee === undefined ? undefined : DEC.test(String(op.operatorFee?.value)) ? BigInt(op.operatorFee.value) : refuse('the operator fee value is not base units');
    if (asked !== undefined && asked > due) refuse(`the operator asks for an operator fee of ${asked} base units, above the schedule you read (${due})`);
    if (total + due > intent.maxTotal) refuse(`price plus fee${due ? ' plus operator fee' : ''} ${total + due} exceeds your limit ${intent.maxTotal}`);
    if (String(intent.agreeNonce).toLowerCase() === String(intent.fundingNonce).toLowerCase()) refuse('agreeNonce and fundingNonce must differ');
    const agree = { type: 'Agree', commitmentId: id, buyer: t.buyer, nonce: own(intent.agreeNonce, op.nonce, 'agreeNonce'), expiresAt: t.timing.offerExpiresAt };
    const c = intent.chain;
    if (c && intent.fundingNonce.toLowerCase() !== fundingNonceOf(t, id, c).toLowerCase()) refuse('on this chain the funding nonce is fixed by the terms: pass fundingNonceOf(terms)');
    const fund = { type: 'FundingAuthorization', scheme: 'erc3009', commitmentId: id, from: t.buyerPaymentAddress, value: total.toString(), token: t.price.token, validAfter: c ? '1970-01-01T00:00:00Z' : t.createdAt, validBefore: t.timing.fundBy, nonce: own(intent.fundingNonce, op.fund?.nonce, 'fundingNonce'), expiresAt: t.timing.fundBy };
    const fundTyped = c ? erc3009Typed('ReceiveWithAuthorization', c, { from: t.buyerPaymentAddress, to: c.collector, value: total, validAfter: 0n, validBefore: secs(t.timing.fundBy), nonce: fund.nonce }) : undefined;
    const slots = [{ slot: 'signature', primaryType: 'Agree', signer: t.buyer, message: agree }, { slot: 'fund.signature', primaryType: fundTyped ? 'ReceiveWithAuthorization' : 'FundingAuthorization', signer: t.buyerPaymentAddress, message: fund, ...(fundTyped ? { typed: fundTyped } : {}) }];
    if (due === 0n) return { path: `/v1/commitments/${id}/agree`, body: { ...agree, signature: null, fund: { ...fund, signature: null } }, slots };
    const feeNonce = intent.operatorFee!.nonce;
    if ([intent.agreeNonce, intent.fundingNonce].some((n) => String(n).toLowerCase() === String(feeNonce).toLowerCase())) refuse('the operator fee nonce must differ from agreeNonce and fundingNonce');
    if (c && feeNonce.toLowerCase() !== operatorFeeNonceOf(id).toLowerCase()) refuse('on this chain the operator fee nonce is fixed by the commitment: pass operatorFeeNonceOf(id)');
    const fee = {
      type: 'TransferAuthorization', scheme: 'erc3009', purpose: 'operator_fee', commitmentId: id, from: t.buyerPaymentAddress, to: intent.operatorFee!.schedule.to, value: due.toString(), token: t.price.token,
      validAfter: c ? '1970-01-01T00:00:00Z' : t.createdAt, validBefore: t.timing.fundBy, nonce: own(feeNonce, op.operatorFee?.nonce, 'operatorFeeNonce'), expiresAt: t.timing.fundBy,
    };
    const feeTyped = c ? erc3009Typed('TransferWithAuthorization', c, { from: t.buyerPaymentAddress, to: fee.to, value: due, validAfter: 0n, validBefore: secs(t.timing.fundBy), nonce: fee.nonce }) : undefined;
    return {
      path: `/v1/commitments/${id}/agree`,
      body: { ...agree, signature: null, fund: { ...fund, signature: null }, operatorFee: { ...fee, signature: null } },
      slots: [...slots, { slot: 'operatorFee.signature', primaryType: feeTyped ? 'TransferWithAuthorization' : 'TransferAuthorization', signer: t.buyerPaymentAddress, message: fee, ...(feeTyped ? { typed: feeTyped } : {}) }],
    };
  }
  if (intent.kind === 'delivery') {
    const m = { commitmentId: id, attempt: 1, ciphertext: { ...intent.ciphertext, cipher: 'aes-256-gcm' }, plaintextSha256: intent.plaintextSha256, plaintextMime: t.deliverable.format, encryptedKeys: intent.encryptedKeys, buyerSealedKeyHash: committedKeyHash(t, intent.encryptedKeys), proofs: [], submittedAt: near(op.submittedAt, 600, 60, 'submittedAt') };
    return { path: `/v1/commitments/${id}/deliveries`, body: { ...m, signature: null }, slots: [{ slot: 'signature', primaryType: 'Delivery', signer: t.seller, message: m }] };
  }
  if (intent.kind === 'early-accept') {
    const m = { type: 'EarlyAccept', commitmentId: id, buyer: t.buyer, attempt: 1, deliveryHash: String(intent.deliveryHash).toLowerCase(), ...afterRejectOf(t, intent), nonce: own(intent.nonce, op.nonce, 'nonce'), expiresAt: near(op.expiresAt, 0, 86_400, 'expiresAt') };
    return { path: `/v1/commitments/${id}/accept`, body: { ...m, signature: null }, slots: [{ slot: 'signature', primaryType: 'EarlyAccept', signer: t.buyer, message: m }] };
  }
  if (intent.kind === 'appeal') {
    const role = intent.me.toLowerCase() === t.buyer.toLowerCase() ? 'buyer' : intent.me.toLowerCase() === t.seller.toLowerCase() ? 'seller' : refuse('you are neither party');
    if (!Number.isSafeInteger(intent.appealBondRateBps) || intent.appealBondRateBps < 0 || intent.appealBondRateBps > 10_000) refuse('appealBondRateBps must come from the club rulebook');
    // SimChain only (ADR-0031 section 8): the full protocol's appeal and its bond; phase one's operators refuse it at prepare.
    const bond = { token: t.price.token, amount: appealBondOf(t.price, intent.appealBondRateBps) };
    const m = { commitmentId: id, appellant: role, appellantAddress: intent.me.toLowerCase(), grounds: intent.grounds ?? 'wrong-outcome', bond, filedAt: near(op.filedAt, 600, 60, 'filedAt') };
    return { path: `/v1/commitments/${id}/appeals`, body: { ...m, signature: null }, slots: [{ slot: 'signature', primaryType: 'Appeal', signer: intent.me, message: m }] };
  }
  const m = { type: 'MutualSettlement', commitmentId: id, deliveryHash: intent.deliveryHash, payouts: intent.payouts, releaseKey: intent.releaseKey, ...afterRejectOf(t, intent), nonce: own(intent.nonce, op.nonce, 'nonce'), expiresAt: near(op.expiresAt, 0, 86_400, 'expiresAt') };
  const slots = [{ slot: 'buyerSignature', signer: t.buyer }, { slot: 'sellerSignature', signer: t.seller }].map((s) => ({ ...s, primaryType: 'MutualSettlement', message: m }));
  if (intent.delivery !== undefined) {
    if (!intent.releaseKey) refuse('a settlement that carries late work releases its key');
    if (String(intent.delivery?.commitmentId).toLowerCase() !== id.toLowerCase()) refuse('the delivery you carry is for another commitment');
    if (deliveryHashOf(intent.delivery).toLowerCase() !== String(intent.deliveryHash).toLowerCase()) refuse("deliveryHash is not the hash of the delivery you carry");
  }
  return { path: `/v1/commitments/${id}/settlements`, body: { ...m, buyerSignature: null, sellerSignature: null, ...(intent.delivery !== undefined ? { delivery: intent.delivery } : {}) }, slots };
}

const diff = (a: J, b: J, at = 'body'): string | null => {
  if (jcs(a) === jcs(b)) return null;
  if (a && b && typeof a === 'object' && typeof b === 'object') for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) { const d = diff(a[k], b[k], `${at}.${k}`); if (d) return d; }
  return at;
};
const ints = (types: J, type: string, v: J): J =>
  type.endsWith('[]') ? v.map((x: J) => ints(types, type.slice(0, -2), x)) : types[type] ? Object.fromEntries(types[type].map((x: J) => [x.name, ints(types, x.type, v?.[x.name])])) : /^u?int\d*$/.test(type) ? BigInt(v) : v;

export function verifyPrepared(prepared: J, intent: Intent, me: string, domain: Domain, settlementNowMs: number): { path: string; body: J; toSign: Array<{ slot: string; typed: J }>; slots: Array<{ slot: string; signer: string; typed: J; digest: Hex }> } {
  if (prepared?.kind !== intent.kind) refuse(`expected a ${intent.kind}, got ${prepared?.kind}`);
  if (!Number.isFinite(settlementNowMs)) refuse('settlement-layer time is unknown');
  const plan = expected(intent, prepared.submit?.body ?? {}, settlementNowMs);
  if (prepared.submit.path !== plan.path) refuse(`submit path ${prepared.submit.path} is not ${plan.path}`);
  const where = diff(lower(plan.body), lower(prepared.submit.body));
  if (where) refuse(`${where} differs from what you asked for`);
  if (!Array.isArray(prepared.sign) || prepared.sign.length !== plan.slots.length) refuse(`expected ${plan.slots.length} signature slot(s), got ${prepared.sign?.length}`);
  const toSign = [];
  const slots: Array<{ slot: string; signer: string; typed: J; digest: Hex }> = [];
  for (const [i, want] of plan.slots.entries()) {
    const got = prepared.sign[i];
    if (got.slot !== want.slot || got.typedData?.primaryType !== want.primaryType || got.signer.toLowerCase() !== want.signer.toLowerCase()) refuse(`slot ${i} is ${got.slot}/${got.typedData?.primaryType}, expected ${want.slot}/${want.primaryType}`);
    const typed = want.typed ?? { domain, types: TYPES, primaryType: want.primaryType, message: ENCODE[want.primaryType]!(want.message) };
    const mine = hashTypedData(typed as J);
    let theirs: string | undefined;
    try {
      const td = got.typedData, types = { ...td.types };
      delete types.EIP712Domain;
      theirs = hashTypedData({ ...td, types, message: ints(types, td.primaryType, td.message) });
    } catch {
      theirs = undefined;
    }
    if (theirs !== mine || got.digest !== mine) refuse(`the typed data for ${want.slot} (domain, types or message) is not the message you intend`);
    if (want.signer.toLowerCase() === me.toLowerCase()) toSign.push({ slot: want.slot, typed });
    slots.push({ slot: want.slot, signer: want.signer.toLowerCase(), typed, digest: mine });
  }
  return { path: plan.path, body: plan.body, toSign, slots };
}

const domainType = (d: J) => ['name:string', 'version:string', 'chainId:uint256', 'verifyingContract:address', 'salt:bytes32'].map((s) => s.split(':')).filter(([n]) => d[n!] !== undefined).map(([name, type]) => ({ name: name!, type: type! }));
const asJson = (types: J, type: string, v: J): J =>
  type.endsWith('[]') ? v.map((x: J) => asJson(types, type.slice(0, -2), x)) : types[type] ? Object.fromEntries(types[type].map((x: J) => [x.name, asJson(types, x.type, v?.[x.name])])) : typeof v === 'bigint' ? v.toString() : /^u?int\d*$/.test(type) ? String(v) : v;

export function typedDataFile(typed: J): J {
  const used = new Set<string>();
  const walk = (t: string) => {
    const base = t.replace(/\[\]$/, '');
    if (!typed.types[base] || used.has(base)) return;
    used.add(base);
    for (const f of typed.types[base]) walk(f.type);
  };
  walk(typed.primaryType);
  const types = Object.fromEntries([...used].sort((a, b) => (a === typed.primaryType ? -1 : b === typed.primaryType ? 1 : a.localeCompare(b))).map((t) => [t, typed.types[t]]));
  const domain = Object.fromEntries(Object.entries(typed.domain).map(([k, v]) => [k, typeof v === 'bigint' ? Number(v) : v]));
  return { types: { EIP712Domain: domainType(domain), ...types }, domain, primaryType: typed.primaryType, message: asJson(typed.types, typed.primaryType, typed.message) };
}

export function digestOfFile(file: J): Hex {
  try {
    const types = { ...file.types };
    delete types.EIP712Domain;
    return hashTypedData({ domain: file.domain, types, primaryType: file.primaryType, message: ints(types, file.primaryType, file.message) });
  } catch {
    return refuse('the file is not EIP-712 typed data: domain, types, primaryType and message');
  }
}

export function paymentSentence(file: J, commitmentId: Hex, token: { id: string; symbol?: string; decimals?: number }, terms?: J): string {
  const m = file.message;
  const units = BigInt(m.value);
  const d = BigInt(token.decimals ?? 0);
  const whole = d > 0n ? ` (${units / 10n ** d}.${(units % 10n ** d).toString().padStart(Number(d), '0')} ${token.symbol ?? token.id})` : '';
  const until = /^[0-9]+$/.test(String(m.validBefore)) ? new Date(Number(m.validBefore) * 1000).toISOString().replace('.000Z', 'Z') : String(m.validBefore);
  const what = file.primaryType === 'TransferWithAuthorization' || file.primaryType === 'TransferAuthorization' ? `to ${m.to}, the operator's fee` : file.primaryType === 'ReceiveWithAuthorization' ? `to ${m.to}, the escrow's collector, into the hold` : 'into the hold';
  const who = terms ? ` The terms: buyer ${String(terms.buyer).toLowerCase()} agrees, seller ${String(terms.seller).toLowerCase()} delivers, and ${String(terms.sellerPayoutAddress).toLowerCase()} is paid on a release. Sign before the offer expires at ${terms.timing?.offerExpiresAt}: after that nothing can fund it.` : '';
  return `${m.from} pays ${units} base units of ${token.id}${whole} ${what}, valid until ${until}, for deal ${commitmentId} only.${who}`;
}

const CANONICAL = /^(0|[1-9][0-9]*)$/;
export function strictTypedDataFile(file: J): void {
  if (!file || typeof file !== 'object' || Array.isArray(file)) refuse('the file is not a JSON object');
  if (jcs(Object.keys(file).sort()) !== jcs(['domain', 'message', 'primaryType', 'types'])) refuse('the file must hold exactly domain, types, primaryType and message');
  const { types, domain, primaryType, message } = file;
  if (!types || typeof types !== 'object' || !domain || typeof domain !== 'object' || typeof primaryType !== 'string') refuse('the file\'s types, domain or primaryType is malformed');
  const known = ['name', 'version', 'chainId', 'verifyingContract', 'salt'];
  if (Object.keys(domain).some((k) => !known.includes(k))) refuse('the file\'s domain has a field EIP712Domain does not');
  if (jcs(types.EIP712Domain ?? null) !== jcs(domainType(domain))) refuse('the file\'s EIP712Domain type is not the domain\'s own fields in the standard order');
  const used = new Set<string>();
  const walk = (t: string) => {
    const base = t.replace(/\[\]$/, '');
    if (!Array.isArray(types[base]) || used.has(base)) return;
    used.add(base);
    for (const f of types[base]) walk(f.type);
  };
  walk(primaryType);
  if (!used.has(primaryType)) refuse(`the file has no type ${primaryType}`);
  if (jcs(Object.keys(types).filter((k) => k !== 'EIP712Domain').sort()) !== jcs([...used].sort())) refuse('the file has a type its primary type does not use');
  const exact = (type: string, v: J, at: string): void => {
    if (type.endsWith('[]')) {
      if (!Array.isArray(v)) refuse(`${at} is not a list`);
      return v.forEach((x: J, i: number) => exact(type.slice(0, -2), x, `${at}[${i}]`));
    }
    if (types[type]) {
      if (!v || typeof v !== 'object' || Array.isArray(v) || jcs(Object.keys(v).sort()) !== jcs(types[type].map((f: J) => f.name).sort())) refuse(`${at} does not hold exactly the fields of ${type}`);
      return types[type].forEach((f: J) => exact(f.type, v[f.name], `${at}.${f.name}`));
    }
    if (/^u?int\d*$/.test(type) && !(typeof v === 'string' && CANONICAL.test(v))) refuse(`${at} is not an integer as a canonical decimal string`);
  };
  exact(primaryType, message, 'message');
}

export function checkPaymentFile(file: J, terms: J, o: { kind: 'funding' | 'operator-fee'; domain: Domain; chain?: ChainPin | undefined; buyer: string; operatorFee?: { to: string; amount: string }; token?: Pin['token'] }): { digest: Hex; summary: string } {
  const id = commitmentIdOf(terms), c = o.chain, t = terms;
  strictTypedDataFile(file);
  if (String(t.buyer).toLowerCase() !== o.buyer.toLowerCase()) refuse(`the terms name ${t.buyer} as the buyer's signing key, not the ${o.buyer} you expect`);
  const pinnedToken = c ? c.tokenDomain.verifyingContract : o.token?.id;
  if (pinnedToken !== undefined && String(t.price.token).toLowerCase() !== pinnedToken.toLowerCase()) refuse(`the terms are in ${t.price.token}, and your pinned settlement layer holds ${pinnedToken}`);
  const payer = String(t.buyerPaymentAddress).toLowerCase();
  const m = file?.message ?? {};
  if (String(m.from).toLowerCase() !== payer) refuse(`the message pays from ${m.from}, not the payment address ${payer} the terms name`);
  let want: J;
  if (o.kind === 'funding') {
    const total = BigInt(t.price.amount) + BigInt(t.adjudication.fee.amount);
    if (BigInt(m.value ?? -1) !== total) refuse(`the message pays ${m.value} base units, not the ${total} the terms hold (price plus adjudication fee)`);
    if (c) {
      const nonce = fundingNonceOf(t, id, c);
      if (String(m.nonce).toLowerCase() !== nonce.toLowerCase()) refuse(`the message's nonce ${m.nonce} is not the ${nonce} these terms give on your pinned deployment: it is for another deal, another rules contract, receiver, chain or margin`);
      want = erc3009Typed('ReceiveWithAuthorization', c, { from: payer, to: c.collector, value: total, validAfter: 0n, validBefore: secs(t.timing.fundBy), nonce });
    } else {
      if (String(m.commitmentId).toLowerCase() !== id) refuse(`the message is for deal ${m.commitmentId}, not ${id}`);
      want = typedOf('FundingAuthorization', { scheme: 'erc3009', commitmentId: id, from: payer, value: total.toString(), token: t.price.token, validAfter: t.createdAt, validBefore: t.timing.fundBy, nonce: m.nonce, expiresAt: t.timing.fundBy }, o.domain);
    }
  } else {
    const fee = o.operatorFee ?? refuse('give the operator fee you read from the operators: its recipient and amount');
    if (String(m.to).toLowerCase() !== fee.to.toLowerCase()) refuse(`the message pays the fee to ${m.to}, not the operator ${fee.to}`);
    if (BigInt(m.value ?? -1) !== BigInt(fee.amount)) refuse(`the message pays a fee of ${m.value} base units, not the ${fee.amount} you read`);
    if (c) {
      const nonce = operatorFeeNonceOf(id);
      if (String(m.nonce).toLowerCase() !== nonce.toLowerCase()) refuse(`the message's nonce ${m.nonce} is not this deal's operator-fee nonce ${nonce}: it is for another deal`);
      want = erc3009Typed('TransferWithAuthorization', c, { from: payer, to: fee.to, value: BigInt(fee.amount), validAfter: 0n, validBefore: secs(t.timing.fundBy), nonce });
    } else {
      if (String(m.commitmentId).toLowerCase() !== id) refuse(`the message is for deal ${m.commitmentId}, not ${id}`);
      want = typedOf('TransferAuthorization', { scheme: 'erc3009', purpose: 'operator_fee', commitmentId: id, from: payer, to: fee.to, value: fee.amount, token: t.price.token, validAfter: t.createdAt, validBefore: t.timing.fundBy, nonce: m.nonce, expiresAt: t.timing.fundBy }, o.domain);
    }
  }
  const digest = digestOfFile(file);
  if (digest !== hashTypedData(want)) refuse('the file is not the message these terms give on your pinned settlement layer (its domain, types or another field differ)');
  const token = o.token && o.token.id.toLowerCase() === String(t.price.token).toLowerCase() ? o.token : { id: t.price.token };
  return { digest, summary: paymentSentence(file, id, token, t) };
}

export const sealedKeyHashOf = (recipient: string, k: J): Hex =>
  hashStruct({ types: TYPES, primaryType: 'EncryptedKey', data: { recipient: recipient as Hex, scheme: k.scheme, ciphertext: k.ciphertext, unlock: { kind: '', round: 0n } } });
const committedKeyHash = (t: J, keys: J[]): Hex => {
  const mine = keys.find((k) => String(k.recipient).toLowerCase() === String(t.buyer).toLowerCase());
  return mine ? sealedKeyHashOf(t.buyer, mine) : `0x${'0'.repeat(64)}`;
};

export const latestDelivery = (items: J[]): J | null =>
  (Array.isArray(items) ? items : []).filter((e) => e?.type === 'delivery.submitted').reduce((a: J, e: J) => (a === null || Number(e.seq) > Number(a.seq) ? e : a), null)?.payload ?? null;

export async function sealForBuyer(key: Uint8Array, t: J): Promise<J> {
  const pk = new Uint8Array(Buffer.from(t.buyerEncryptionPublicKey, 'base64url'));
  if (pk.length !== 32 || nacl.scalarMult(new Uint8Array(32).fill(1), pk).every((b) => b === 0)) throw new Refusal("refusing to seal: the buyer's encryption key is not a usable x25519 key, and anyone could open a key sealed to it");
  const material = await crypto.subtle.importKey('raw', new Uint8Array(key), 'HKDF', false, ['deriveBits']);
  const info = new Uint8Array([...new TextEncoder().encode('holdback/derived-seal/1'), 0, ...hexBytes(t.buyer), ...pk]);
  const okm = new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: hexBytes(commitmentIdOf(t)), info }, material, 448));
  const eph = nacl.box.keyPair.fromSecretKey(okm.slice(0, 32)), nonce = okm.slice(32);
  return { recipient: t.buyer, scheme: 'x25519-xsalsa20poly1305', ciphertext: b64u(new Uint8Array([...eph.publicKey, ...nonce, ...nacl.box(new Uint8Array(key), nonce, pk, eph.secretKey)])) };
}

export const deliveryHashOf = (d: J): Hex =>
  hashStruct({
    types: typesOf('Delivery', d),
    primaryType: 'Delivery',
    data: {
      ...d, ciphertext: { uri: d.ciphertext.uri, sha256: d.ciphertext.sha256, bytes: BigInt(d.ciphertext.bytes), cipher: d.ciphertext.cipher }, submittedAt: secs(d.submittedAt),
      encryptedKeys: d.encryptedKeys.map((k: J) => ({ recipient: k.recipient, scheme: k.scheme, ciphertext: k.ciphertext, unlock: k.unlock ? { kind: k.unlock.kind, round: BigInt(k.unlock.round ?? 0) } : { kind: '', round: 0n } })),
    },
  });

export type EnvelopeMaterial = {
  terms: J;
  delivery: J;
  recorded: { deliveryHash: Hex; plaintextSha256: string; ciphertext: { uri: string; sha256: string } };
  ciphertext: Uint8Array;
  encryptionSecretKey: Uint8Array;
};
export type Opened = { commitmentId: Hex; attempt: number; deliveryHash: Hex; plaintextSha256: string; plaintext: Uint8Array };
const sha256Of = async (b: Uint8Array) => `sha256:${Buffer.from(await crypto.subtle.digest('SHA-256', new Uint8Array(b))).toString('hex')}`;

export async function openOwnEnvelope(x: EnvelopeMaterial): Promise<Opened> {
  const t = x.terms, d = x.delivery, id = commitmentIdOf(t);
  if (String(d?.commitmentId).toLowerCase() !== id.toLowerCase()) refuse(`the delivery you were handed is for another commitment (${d?.commitmentId}), not ${id}`);
  if (x.encryptionSecretKey?.length !== 32 || Buffer.from(nacl.box.keyPair.fromSecretKey(x.encryptionSecretKey).publicKey).toString('base64url') !== t.buyerEncryptionPublicKey) {
    refuse(`your encryption key is not the buyerEncryptionPublicKey in the terms (${t.buyerEncryptionPublicKey}); open with the secret key for that public key`);
  }
  const hash = deliveryHashOf(d);
  if (hash !== String(x.recorded?.deliveryHash).toLowerCase()) refuse(`the delivery you were handed (${hash}) is not the one the settlement layer holds (${x.recorded?.deliveryHash}); ask the seller for the signed delivery it submitted`);
  const mine = (d.encryptedKeys as J[]).filter((k) => String(k.recipient).toLowerCase() === String(t.buyer).toLowerCase());
  if (mine.length !== 1) refuse(mine.length ? 'the delivery has more than one envelope for you; which one is released is not yours to choose' : 'the delivery has no envelope for you');
  if (d.buyerSealedKeyHash !== undefined && sealedKeyHashOf(t.buyer, mine[0]) !== String(d.buyerSealedKeyHash).toLowerCase()) refuse('your envelope is not the key the delivery commits to you (buyerSealedKeyHash): the settlement layer would release no key for it');
  const env = Buffer.from(String(mine[0].ciphertext), 'base64url');
  const key = mine[0].scheme === 'x25519-xsalsa20poly1305' && env.length === 104 ? nacl.box.open(env.subarray(56), env.subarray(32, 56), env.subarray(0, 32), x.encryptionSecretKey) : null;
  if (!key || key.length !== 32) {
    refuse('your envelope does not open with your encryption key: the seller sealed it to another key. Do not accept early; an adjudicator\'s decision re-seals the key to your terms key');
  }
  const ct = new Uint8Array(x.ciphertext);
  if ((await sha256Of(ct)) !== d.ciphertext.sha256) refuse(`the ciphertext you fetched (${await sha256Of(ct)}) does not match the delivery's signed ciphertext.sha256 ${d.ciphertext.sha256}`);
  let plaintext: Uint8Array | undefined;
  try {
    const aes = await crypto.subtle.importKey('raw', new Uint8Array(key!), 'AES-GCM', false, ['decrypt']);
    plaintext = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ct.slice(0, 12) }, aes, ct.slice(12)));
  } catch {
    refuse('the ciphertext does not decrypt with the content key in your envelope');
  }
  const got = await sha256Of(plaintext!);
  if (got !== d.plaintextSha256) refuse(`the decrypted work's hash ${got} is not the delivery's signed plaintextSha256 ${d.plaintextSha256}`);
  return { commitmentId: id, attempt: d.attempt, deliveryHash: hash, plaintextSha256: got, plaintext: plaintext! };
}

const SALT = /^0x[0-9a-f]{64}$/;
const whole = (ts: J) => typeof ts === 'string' && Number.isFinite(Date.parse(ts)) && Date.parse(ts) % 1000 === 0;

export type PrivateOfferInput = {
  clubId: string;
  rulebookHash: Hex;
  seller: string;
  buyer: { address: string; encryptionPublicKey: string; paymentAddress?: string };
  sellerPayoutAddress?: string;
  adjudicators: { primary: string; fallback: string; appeal: string };
  registration: { policy: J; policyHash: Hex; registry: { hash: Hex }; fee: { min: J } };
  price: J;
  fee?: J;
  deliverable: J;
  acceptance: J;
  timing?: Record<string, number>;
  level?: 'private' | 'judgment';
  sellerEncryptionPublicKey: string;
  createdAt: string;
  release?: 'on_decision_and_key' | 'on_decision';
  nonce: Hex;
  salts: { deliverable: Hex; acceptance: Hex };
};

export const LEVELS = ['private', 'judgment', 'public'] as const;
export const isProjection = (served: J): boolean => served?.schemaVersion === undefined && typeof served?.commitmentId === 'string' && typeof served?.hashes?.deliverableHash === 'string';

export function sealableTerms(plain: J, x: { level: string; sellerEncryptionPublicKey: string; salts: { deliverable: Hex; acceptance: Hex } }): J {
  if (x.level !== 'private' && x.level !== 'judgment') refuse(`a sealed offer is at level private or judgment, not ${JSON.stringify(x.level)}`);
  if (!SALT.test(String(x.salts?.deliverable)) || !SALT.test(String(x.salts?.acceptance)) || x.salts.deliverable === x.salts.acceptance) refuse('both salts must be 32 random bytes of lowercase hex, and they must differ');
  return { ...plain, disclosure: { level: x.level }, deliverable: { ...plain.deliverable, salt: x.salts.deliverable, sellerEncryptionPublicKey: x.sellerEncryptionPublicKey }, acceptance: { ...plain.acceptance, salt: x.salts.acceptance } };
}

const TYPE_OF: Record<string, (v: J) => boolean> = {
  object: (v) => v !== null && typeof v === 'object' && !Array.isArray(v), array: Array.isArray, string: (v) => typeof v === 'string', boolean: (v) => typeof v === 'boolean', integer: (v) => Number.isInteger(v),
};
function schemaProblem(s: J, v: J, at: string): string | null {
  if (s.$ref) return schemaProblem((TERMS_DEFS as J)[s.$ref], v, at);
  const no = (why: string) => `${at || '/'} ${why}`;
  if (s.type && !TYPE_OF[s.type]!(v)) return no(`must be ${s.type}`);
  if (s.oneOf) {
    const kinds = s.oneOf.map((x: J) => x.properties?.type?.const);
    if (kinds.every((k: J) => k !== undefined) && TYPE_OF['object']!(v)) {
      const own = s.oneOf[kinds.indexOf(v.type)];
      return own ? schemaProblem(own, v, at) : `${at}/type must be one of ${kinds.join(', ')}`;
    }
    if (s.oneOf.filter((x: J) => schemaProblem(x, v, at) === null).length !== 1) return no(`must have exactly one of these shapes: ${s.oneOf.map((x: J) => `{${(x.required ?? []).join(', ')}}`).join(' or ')}`);
  }
  if ('const' in s && v !== s.const) return no(`must be ${JSON.stringify(s.const)}`);
  if (s.enum && !s.enum.includes(v)) return no(`must be one of ${s.enum.join(', ')}`);
  if (typeof v === 'string') {
    if (s.maxLength !== undefined && [...v].length > s.maxLength) return no(`must not have more than ${s.maxLength} characters`);
    if (s.pattern && !new RegExp(s.pattern, 'u').test(v)) return no(`must match the pattern ${s.pattern}`);
    if (s.format === 'uri' && !URI.test(v)) return no('must be an absolute URI');
  }
  if (typeof v === 'number') {
    if (s.minimum !== undefined && v < s.minimum) return no(`must be at least ${s.minimum}`);
    if (s.maximum !== undefined && v > s.maximum) return no(`must be at most ${s.maximum}`);
  }
  if (Array.isArray(v)) {
    if (s.minItems !== undefined && v.length < s.minItems) return no(`must have at least ${s.minItems} items`);
    if (s.maxItems !== undefined && v.length > s.maxItems) return no(`must not have more than ${s.maxItems} items`);
    for (const [i, x] of s.items ? v.entries() : []) {
      const bad = schemaProblem(s.items, x, `${at}/${i}`);
      if (bad) return bad;
    }
  } else if (v && typeof v === 'object') {
    if (s.minProperties !== undefined && Object.keys(v).length < s.minProperties) return no(`must have at least ${s.minProperties} properties`);
    for (const k of s.required ?? []) if (!Object.hasOwn(v, k)) return no(`must have the property ${k}`);
    for (const [k, x] of Object.entries(v)) {
      const known = Object.hasOwn(s.properties ?? {}, k);
      if (!known && s.additionalProperties === false) return no(`must not have the property ${printableText(JSON.stringify(k))}`);
      const bad = known ? schemaProblem(s.properties[k], x, `${at}/${k}`) : null;
      if (bad) return bad;
    }
  }
  return s.if && schemaProblem(s.if, v, at) === null ? schemaProblem(s.then, v, at) : null;
}
function valueProblem(v: J, at: string, money = true): string | null {
  if (typeof v === 'number') return Number.isInteger(v) && !Number.isSafeInteger(v) ? `${at} is not an exact integer` : null;
  if (typeof v === 'string') return ADDRESS.test(v) && !isAddress(v, { strict: true }) ? `${at} has an invalid address checksum` : null;
  if (!v || typeof v !== 'object') return null;
  if (money && Object.keys(v).sort().join() === 'amount,token' && (v.token === '' || !DEC.test(v.amount) || BigInt(v.amount) >= 2n ** 256n)) return `${at}/amount is not a uint256 base-units amount`;
  for (const [k, x] of Object.entries(v)) {
    const bad = valueProblem(x, `${at}/${printableText(k)}`, money && !(k === 'schema' && v.type === 'json_schema'));
    if (bad) return bad;
  }
  return null;
}
export function bodiesProblem(terms: J): string | null {
  let bodies: J;
  try {
    bodies = JSON.parse(jcs({ deliverable: terms?.deliverable, acceptance: terms?.acceptance }));
  } catch {
    return 'the deliverable or the acceptance is not JSON data';
  }
  const bad = schemaProblem(TERMS_BODIES, bodies, '') ?? valueProblem(bodies, '');
  if (bad) return bad;
  const ids = bodies.acceptance.deterministicChecks.map((c: J) => c.id);
  const twice = ids.find((id: string, i: number) => ids.indexOf(id) !== i);
  return twice === undefined ? null : `/acceptance/deterministicChecks uses the id ${twice} for more than one check`;
}

export function agreedBodies(terms: J): { deliverable: J; acceptance: J } {
  if (terms?.disclosure?.level === 'public') return { deliverable: terms.deliverable, acceptance: terms.acceptance };
  const { salt: _s, sellerEncryptionPublicKey: _k, ...deliverable } = terms?.deliverable ?? {}; // eslint-disable-line @typescript-eslint/no-unused-vars
  const { salt: _a, ...acceptance } = terms?.acceptance ?? {}; // eslint-disable-line @typescript-eslint/no-unused-vars
  return { deliverable, acceptance };
}

export function inOwnNames(record: J, terms: J): J {
  if (!record || terms?.disclosure?.level === 'public' || !terms?.acceptance) return record;
  const names = new Map<string, string>([
    ...(terms.acceptance.deterministicChecks ?? []).map((c: J, i: number) => [`check-${i + 1}`, String(c.id)] as const),
    ...(terms.acceptance.rubric?.criteria ?? []).map((c: J, i: number) => [`criterion-${i + 1}`, String(c.id)] as const),
  ]);
  const own = (s: J): J => (typeof s === 'string' ? (names.get(s) ?? s) : s);
  const inText = (s: J): J => (typeof s === 'string' ? s.replace(/\b(?:check|criterion)-\d+\b/g, (x) => names.get(x) ?? x) : s);
  return {
    ...record,
    deterministic: (record.deterministic ?? []).map((c: J) => ({ ...c, checkId: own(c.checkId) })),
    ...(record.panel ? { panel: { ...record.panel, members: (record.panel.members ?? []).map((m: J) => (m.verdict?.criteria ? { ...m, verdict: { ...m.verdict, criteria: m.verdict.criteria.map((c: J) => ({ ...c, id: own(c.id) })) } } : m)) } } : {}),
    ...(record.aggregate ? { aggregate: { ...record.aggregate, reasons: (record.aggregate.reasons ?? []).map(inText) } } : {}),
  };
}

export function privateOfferTerms(x: PrivateOfferInput): J {
  if (jcsHash(x.registration.policy) !== x.registration.policyHash) refuse("the adjudicator's policyHash does not match its policy");
  if (!whole(x.createdAt)) refuse('createdAt must be settlement-layer time in whole seconds');
  if (!SALT.test(String(x.nonce)) || !SALT.test(String(x.salts?.deliverable)) || !SALT.test(String(x.salts?.acceptance))) refuse('nonce and both salts must be 32 random bytes of lowercase hex');
  if (x.salts.deliverable === x.salts.acceptance) refuse('use a different salt for each body');
  const level = x.level ?? 'private';
  if (level !== 'private' && level !== 'judgment') refuse('a private offer is at level private or judgment');
  const plus = (ts: string, s: number) => iso(Date.parse(ts) + s * 1000);
  const timing = { ...DEFAULT_TIMING, ...x.timing };
  const createdAt = iso(Date.parse(x.createdAt));
  const deliverBy = plus(createdAt, timing['deliverWithinSec']!), judgeBy = plus(deliverBy, timing['judgeWithinSec']!);
  return {
    schemaVersion: '0.9', clubId: x.clubId, rulebookHash: x.rulebookHash, buyer: x.buyer.address.toLowerCase(), seller: x.seller.toLowerCase(),
    buyerPaymentAddress: moneyAddress(x.buyer.paymentAddress, x.buyer.address, 'buyer.paymentAddress'), sellerPayoutAddress: moneyAddress(x.sellerPayoutAddress, x.seller, 'sellerPayoutAddress'),
    deliverable: { ...x.deliverable, salt: x.salts.deliverable, sellerEncryptionPublicKey: x.sellerEncryptionPublicKey },
    acceptance: { ...x.acceptance, salt: x.salts.acceptance },
    price: x.price,
    adjudication: { adjudicator: x.adjudicators.primary.toLowerCase(), fallbackAdjudicator: x.adjudicators.fallback.toLowerCase(), appealAdjudicator: x.adjudicators.appeal.toLowerCase(), policyId: x.registration.policy.id, fee: x.fee ?? x.registration.fee.min, registryHash: x.registration.registry.hash, policyHash: x.registration.policyHash },
    timing: { offerExpiresAt: plus(createdAt, timing['offerExpiresInSec']!), fundBy: plus(createdAt, timing['fundWithinSec']!), deliverBy, judgeBy, fallbackBy: plus(judgeBy, timing['fallbackWithinSec']!), appealWindowSec: timing['appealWindowSec'], appealDecideSec: timing['appealDecideSec'], rejectGraceSec: timing['rejectGraceSec'], maxSubmissions: 1 },
    settlement: { mode: 'guaranteed_on_decision', token: x.price.token, release: x.release ?? 'on_decision_and_key' }, remedy: { onReject: 'full_refund' }, disclosure: { level },
    buyerEncryptionPublicKey: x.buyer.encryptionPublicKey, nonce: x.nonce, createdAt,
  };
}

const b64u = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const hexBytes = (h: string) => new Uint8Array(Buffer.from(h.slice(2), 'hex'));
const aadOf = (id: Hex, name: 'deliverable' | 'acceptance') => new Uint8Array([...hexBytes(id), ...new TextEncoder().encode(name)]);

export async function sealPart(body: J, id: Hex, name: 'deliverable' | 'acceptance', key: Uint8Array): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aes = await crypto.subtle.importKey('raw', new Uint8Array(key), 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aadOf(id, name) }, aes, new TextEncoder().encode(jcs(body))));
  return b64u(new Uint8Array([...iv, ...ct]));
}

export async function openPart(part: J, id: Hex, name: 'deliverable' | 'acceptance', key: Uint8Array): Promise<J> {
  const bytes = new Uint8Array(Buffer.from(String(part?.ciphertext), 'base64url'));
  let text: string;
  try {
    const aes = await crypto.subtle.importKey('raw', new Uint8Array(key), 'AES-GCM', false, ['decrypt']);
    text = new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: aadOf(id, name) }, aes, bytes.slice(12)));
  } catch {
    return refuse(`the ${name} does not decrypt with its key for this commitment`);
  }
  let body: J;
  try {
    body = JSON.parse(text);
  } catch {
    return refuse(`the ${name} is not JSON`);
  }
  if (jcs(body) !== text || jcsHash(body) !== String(part.hash).toLowerCase()) refuse(`the ${name} does not hash to the ${name}Hash the terms bind`);
  return body;
}

export function sealKeyTo(key: Uint8Array, recipient: string, encryptionPublicKey: string): J {
  const eph = nacl.box.keyPair();
  const nonce = nacl.randomBytes(24);
  const box = nacl.box(key, nonce, new Uint8Array(Buffer.from(encryptionPublicKey, 'base64url')), eph.secretKey);
  return { recipient: recipient.toLowerCase(), scheme: 'x25519-xsalsa20poly1305', ciphertext: b64u(new Uint8Array([...eph.publicKey, ...nonce, ...box])) };
}

export function openEnvelopeKey(envelopes: J[], me: string, secretKey: Uint8Array): Uint8Array {
  const mine = (envelopes ?? []).filter((e) => String(e.recipient).toLowerCase() === me.toLowerCase());
  if (mine.length !== 1) refuse(mine.length ? 'more than one envelope names you' : 'no envelope names you');
  const env = Buffer.from(String(mine[0].ciphertext), 'base64url');
  const key = mine[0].scheme === 'x25519-xsalsa20poly1305' && env.length === 104 ? nacl.box.open(env.subarray(56), env.subarray(32, 56), env.subarray(0, 32), secretKey) : null;
  return key && key.length === 32 ? key : refuse('your envelope does not open with your key');
}

export async function sealPrivateTerms(terms: J, readers: Array<{ address: string; encryptionPublicKey: string }>): Promise<{ sealed: J; id: Hex; keys: { deliverable: Uint8Array; acceptance: Uint8Array } }> {
  const id = commitmentIdOf(terms);
  const keys = { deliverable: crypto.getRandomValues(new Uint8Array(32)), acceptance: crypto.getRandomValues(new Uint8Array(32)) };
  const part = async (name: 'deliverable' | 'acceptance') => ({ hash: jcsHash(terms[name]), ciphertext: await sealPart(terms[name], id, name, keys[name]), envelopes: readers.map((r) => sealKeyTo(keys[name], r.address, r.encryptionPublicKey)) });
  const { deliverable: _d, acceptance: _a, ...rest } = terms; // eslint-disable-line @typescript-eslint/no-unused-vars
  return { sealed: { ...rest, privateTerms: { deliverable: await part('deliverable'), acceptance: await part('acceptance') } }, id, keys };
}

export async function openPrivateTerms(sealed: J, id: Hex, me: string, secretKey: Uint8Array): Promise<J> {
  const p = sealed?.privateTerms ?? refuse('these terms carry no privateTerms');
  const { privateTerms: _p, id: _i, signatures: _s, adjudicatorAcceptance: _a, ...rest } = sealed; // eslint-disable-line @typescript-eslint/no-unused-vars
  const deliverable = await openPart(p.deliverable, id, 'deliverable', openEnvelopeKey(p.deliverable.envelopes, me, secretKey));
  const acceptance = await openPart(p.acceptance, id, 'acceptance', openEnvelopeKey(p.acceptance.envelopes, me, secretKey));
  const terms = { ...rest, deliverable, acceptance };
  if (commitmentIdOf(terms) !== id) refuse('the opened terms are not the commitment you asked for');
  return terms;
}

export async function verifyDelegation(d: J, want: { dealKey: string; dealEncryptionKey?: string; clubId: string; role: 'buyer' | 'seller'; price: J; nowMs: number }, domain: Domain): Promise<void> {
  if (d?.type !== 'Delegation') refuse('not a Delegation');
  let signer: string;
  try {
    signer = await recoverTypedDataAddress({ ...typedOf('Delegation', d, domain), signature: d.signature });
  } catch {
    return refuse('the delegation signature does not parse');
  }
  if (signer.toLowerCase() !== String(d.agent).toLowerCase()) refuse('the delegation is not signed by the agent it names');
  if (String(d.dealKey).toLowerCase() !== want.dealKey.toLowerCase()) refuse(`the delegation certifies ${d.dealKey}, not ${want.dealKey}`);
  if (want.dealEncryptionKey !== undefined && d.dealEncryptionKey !== want.dealEncryptionKey) refuse('the delegation certifies another encryption key than the terms use');
  if (d.clubId !== want.clubId) refuse(`the delegation is for club ${d.clubId}, not ${want.clubId}`);
  if (!d.scope?.roles?.includes(want.role)) refuse(`the delegation does not allow the ${want.role} role`);
  if (!(want.nowMs < Date.parse(d.expiresAt)) || !(want.nowMs < Date.parse(d.scope.expiresAt))) refuse('the delegation has expired');
  if (d.scope.maxPerCommitment.token !== want.price.token || BigInt(d.scope.maxPerCommitment.amount) < BigInt(want.price.amount)) refuse('the price exceeds the delegation per-commitment cap');
}

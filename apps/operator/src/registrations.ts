import {
  canonicalKeccak,
  messageDigest,
  parseAdjudicator,
  parseMessage,
  registrationBodyHash,
  registrationMessageOf,
  signMessage,
  verifyMessage,
  type AdjudicatorPolicy,
  type Address,
  type Hex32,
  type HoldbackDomain,
  type RegisteredAdjudicator,
  type RegistrationEnvelope,
  type Signature,
  type Timestamp,
  type TokenAmount,
} from '@holdback/core';
import { decodePublicKey } from '@holdback/core/crypto';
import nacl from 'tweetnacl';
import { fieldOf, type ApiProblem, type ApiProblemType } from './problems.js';

export interface Bond {
  junior: TokenAmount;
  senior: TokenAmount;
  reserved: TokenAmount;
}

export interface StoredRegistration {
  record: RegisteredAdjudicator;
  registeredAt: Timestamp;
  seq?: number;
}

export interface RegistrationStore {
  get(address: Address): Promise<StoredRegistration | undefined>;
  put(r: StoredRegistration): Promise<void>;
  list(): Promise<StoredRegistration[]>;
  policy?(hash: Hex32): Promise<AdjudicatorPolicy | undefined>;
}

export const firstStored = (a: StoredRegistration, b: StoredRegistration): number =>
  a.seq !== undefined && b.seq !== undefined ? a.seq - b.seq : Date.parse(a.registeredAt) - Date.parse(b.registeredAt);

const lc = (a: string) => a.toLowerCase();

export class MemoryRegistrationStore implements RegistrationStore {
  private readonly rows = new Map<string, StoredRegistration>();
  private readonly policies = new Map<string, AdjudicatorPolicy>();
  async get(address: Address): Promise<StoredRegistration | undefined> {
    const r = this.rows.get(lc(address));
    return r && structuredClone(r);
  }
  async put(r: StoredRegistration): Promise<void> {
    this.rows.set(lc(r.record.address), structuredClone(r));
    this.policies.set(r.record.policyHash, structuredClone(r.record.policy));
  }
  async list(): Promise<StoredRegistration[]> {
    return [...this.rows.values()].map((r) => structuredClone(r));
  }
  async policy(hash: Hex32): Promise<AdjudicatorPolicy | undefined> {
    const p = this.policies.get(hash);
    return p && structuredClone(p);
  }
}

export class RegistrationError extends Error {
  constructor(readonly problem: ApiProblem) {
    super(problem.detail);
  }
}
const refuse = (type: ApiProblemType, detail: string, field?: string): never => {
  throw new RegistrationError({ type, detail, ...(field ? { field } : {}) });
};
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

const zulu = (t: Timestamp): Timestamp => new Date(Date.parse(t)).toISOString().replace('.000Z', 'Z') as Timestamp;

function canonicalSignature(sig: Signature): Signature {
  const s = BigInt(`0x${sig.slice(66, 130)}`);
  const v = Number.parseInt(sig.slice(130), 16);
  const parity = v === 0 || v === 27 ? 0 : v === 1 || v === 28 ? 1 : undefined;
  if (parity === undefined) return sig;
  const high = s > N / 2n;
  const s2 = high ? N - s : s;
  const v2 = 27 + (high ? 1 - parity : parity);
  return `0x${sig.slice(2, 66)}${s2.toString(16).padStart(64, '0')}${v2.toString(16)}` as Signature;
}

export const MAX_REGISTRATION_BYTES = 196_608;

const SHAPE =
  'the body is your adjudicator record (adjudicator.schema.json) as GET /v1/adjudicators/{address} serves it, with `pool` holding only `terms` and the `registration` envelope {keyId, bodyHash, issuedAt, nonce, expiresAt, signature} you signed as AdjudicatorRegistration';

export async function checkRegistration(raw: unknown, o: { domain: HoldbackDomain; now: Timestamp }): Promise<RegisteredAdjudicator> {
  if (!isObj(raw)) return refuse('invalid_terms', SHAPE);
  const pool = raw['pool'];
  if (isObj(pool) && ['junior', 'senior', 'reserved'].some((k) => k in pool)) {
    refuse('invalid_terms', 'pool holds terms only: the settlement layer holds the balances, and this node serves them beside your record', 'pool');
  }
  if (!isObj(raw['registration'])) refuse('invalid_terms', `registration is required: ${SHAPE}`, 'registration');
  const fee = isObj(raw['fee']) && isObj(raw['fee']['min']) ? raw['fee']['min']['token'] : undefined;
  const zero = { token: typeof fee === 'string' ? fee : 'tUSD', amount: '0' };
  const served = parseAdjudicator({ ...raw, pool: { ...(isObj(pool) ? pool : {}), junior: zero, senior: zero, reserved: zero } });
  if (!served.ok) return refuse('invalid_terms', served.error.detail, fieldOf(served.error.detail));
  const parsed = { ...served.value, pool: { terms: served.value.pool.terms } } as RegisteredAdjudicator;
  const p = parsed.policy;
  for (const [field, need, of, size] of [
    ['minValid', p.minValid, 'panelSize', p.panelSize],
    ['minValidAppeal', p.minValidAppeal, 'appealPanelSize', p.appealPanelSize],
    ['minFamilies', p.minFamilies, 'panelSize', p.panelSize],
    ['minFamilies', p.minFamilies, 'appealPanelSize', p.appealPanelSize],
    ['minFamiliesAppeal', p.minFamiliesAppeal, 'appealPanelSize', p.appealPanelSize],
  ] as const) {
    if (need > size) refuse('invalid_terms', `policy.${field} ${need} is more than policy.${of} ${size}: no panel of ${size} judges can meet it`, `policy.${field}`);
  }
  const m = parseMessage(registrationMessageOf(parsed));
  if (!m.ok) return refuse('invalid_terms', `the AdjudicatorRegistration rebuilt from your record: ${m.error.detail}`);
  const e = parsed.registration;
  const record: RegisteredAdjudicator = { ...parsed, registration: { ...e, issuedAt: zulu(e.issuedAt), expiresAt: zulu(e.expiresAt), signature: canonicalSignature(e.signature) } };
  const message = registrationMessageOf(record);
  let key: Uint8Array | undefined;
  try {
    key = decodePublicKey(record.encryptionPublicKey);
  } catch {
    refuse('invalid_terms', 'encryptionPublicKey must be a 32-byte x25519 public key, base64url', 'encryptionPublicKey');
  }
  if (nacl.scalarMult(nacl.box.keyPair().secretKey, key!).every((b) => b === 0)) {
    refuse('invalid_terms', 'encryptionPublicKey is a low-order x25519 point: no seller can seal a content key to it', 'encryptionPublicKey');
  }
  const recompute = (name: string, got: string, want: string, of: string) => {
    if (got !== want) refuse('invalid_terms', `${name} ${got} is not keccak256 of the RFC 8785 JSON of ${of} (${want})`, name);
  };
  recompute('policyHash', record.policyHash, canonicalKeccak(record.policy), 'policy');
  recompute('poolTermsHash', record.poolTermsHash, canonicalKeccak(record.pool.terms), 'pool.terms');
  recompute('registration.bodyHash', record.registration.bodyHash, registrationBodyHash(record), 'your record without `registration`, with `pool` holding only `terms`');
  const { issuedAt, expiresAt } = record.registration;
  if (!(Date.parse(issuedAt) < Date.parse(expiresAt))) refuse('invalid_terms', `registration.issuedAt ${issuedAt} must be before registration.expiresAt ${expiresAt}`, 'registration.issuedAt');
  if (!(await verifyMessage(o.domain, message, record.address))) {
    refuse('invalid_signature', `the registration is not signed by ${record.address} as AdjudicatorRegistration under this node's EIP-712 domain (chainId ${o.domain.chainId}, verifyingContract ${o.domain.verifyingContract})`);
  }
  if (!(Date.parse(o.now) < Date.parse(expiresAt))) refuse('deadline_passed', `the registration expired at ${expiresAt}; sign a new one with a later expiresAt`);
  return record;
}

const queues = new WeakMap<RegistrationStore, Promise<unknown>>();
function serially<T>(store: RegistrationStore, f: () => Promise<T>): Promise<T> {
  const run = (queues.get(store) ?? Promise.resolve()).then(f, f);
  queues.set(store, run.catch(() => undefined));
  return run;
}

export type RegistrationChange = 'unchanged' | 'new' | 'replaced';

const digestOf = (domain: HoldbackDomain, r: RegisteredAdjudicator): string => {
  const { signature: _s, ...unsigned } = registrationMessageOf(r);
  void _s;
  return messageDigest(domain, unsigned);
};

export function register(
  store: RegistrationStore,
  raw: unknown,
  o: { domain: HoldbackDomain; now: Timestamp; dryRun?: boolean },
): Promise<{ stored: StoredRegistration; change: RegistrationChange }> {
  return serially(store, async () => {
    const record = await checkRegistration(raw, o);
    const served = await store.get(record.address);
    if (served && digestOf(o.domain, served.record) === digestOf(o.domain, record)) return { stored: served, change: 'unchanged' };
    if (served && !(Date.parse(record.registration.issuedAt) > Date.parse(served.record.registration.issuedAt))) {
      refuse('invalid_state', `this node serves a registration for ${record.address} issued at ${served.record.registration.issuedAt}; a replacement needs a later issuedAt`);
    }
    const stored = { record, registeredAt: served?.registeredAt ?? o.now };
    if (!o.dryRun) await store.put(stored);
    return { stored, change: served ? 'replaced' : 'new' };
  });
}

export async function signRegistration(
  privateKey: `0x${string}`,
  domain: HoldbackDomain,
  body: Omit<RegisteredAdjudicator, 'registration'>,
  envelope: Omit<RegistrationEnvelope, 'bodyHash' | 'signature'>,
): Promise<RegisteredAdjudicator> {
  const draft = { ...body, registration: { ...envelope, bodyHash: registrationBodyHash(body), signature: '0x' as const } };
  const { signature: _unsigned, ...message } = registrationMessageOf(draft);
  void _unsigned;
  return { ...draft, registration: { ...draft.registration, signature: await signMessage(privateKey, domain, message) } };
}

export function freeBond(bond: Bond, token: string): bigint {
  if (lc(bond.junior.token) !== lc(token)) return 0n;
  const free = BigInt(bond.junior.amount) + BigInt(bond.senior.amount) - BigInt(bond.reserved.amount);
  return free > 0n ? free : 0n;
}

export const hasBond = (bond: Bond): boolean => BigInt(bond.junior.amount) + BigInt(bond.senior.amount) > 0n;

import nacl from 'tweetnacl';
import { recoverMessageAddress, recoverTypedDataAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { asReceived, refusedBy, routeOf, takeIn, theirWords, withWords } from './answers.ts';
import {
  latestDelivery,
  sealForBuyer,
  bodiesProblem,
  commitmentIdOf,
  configuredDomain,
  freshNonce,
  fundingNonceOf,
  jcs,
  jcsHash,
  openOwnEnvelope,
  operatorFeeNonceOf,
  isProjection,
  openPrivateTerms,
  privateOfferTerms,
  publicOfferTerms,
  Refusal,
  sealableTerms,
  sealPrivateTerms,
  typedOf,
  verifyDelegation,
  verifyPrepared,
  type ChainPin,
  type Domain,
  type EnvelopeMaterial,
  type Intent,
} from './verify.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const DEAL_KEY_TYPES = { DealKey: [{ name: 'commitmentId', type: 'bytes32' }, { name: 'adjudicator', type: 'address' }, { name: 'encryptionPublicKey', type: 'string' }, { name: 'issuedAt', type: 'uint64' }] } as const;
async function signedDealKey(read: J, commitmentId: string, adjudicator: string, domain: Domain): Promise<string | null> {
  const k = asReceived(read);
  if (!k || k.type !== 'DealKey' || String(k.commitmentId).toLowerCase() !== commitmentId.toLowerCase() || String(k.adjudicator).toLowerCase() !== adjudicator.toLowerCase()) return null;
  try {
    const key = new Uint8Array(Buffer.from(String(k.encryptionPublicKey), 'base64url'));
    if (key.length !== 32 || nacl.scalarMult(nacl.box.keyPair().secretKey, key).every((b) => b === 0)) return null;
    const signer = await recoverTypedDataAddress({ domain, types: DEAL_KEY_TYPES, primaryType: 'DealKey', message: { commitmentId: k.commitmentId, adjudicator: k.adjudicator, encryptionPublicKey: k.encryptionPublicKey, issuedAt: BigInt(Date.parse(k.issuedAt) / 1000) }, signature: k.signature });
    return signer.toLowerCase() === adjudicator.toLowerCase() ? k.encryptionPublicKey : null;
  } catch {
    return null;
  }
}
export async function agreedDealKey(served: J[], commitmentId: string, adjudicator: string, domain: Domain): Promise<string | null> {
  const keys = new Set<string>();
  for (const k of served) {
    const key = await signedDealKey(k, commitmentId, adjudicator, domain);
    if (key) keys.add(key);
  }
  return keys.size === 1 ? [...keys][0]! : null;
}
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const bytes = (b: Uint8Array) => new Uint8Array(b);
const refusal = (why: string): never => {
  throw new Refusal(`refusing to submit: ${why}`);
};
const sha = async (b: Uint8Array) => `sha256:${Buffer.from(await crypto.subtle.digest('SHA-256', bytes(b))).toString('hex')}`;
const DECLINED = /^The primary adjudicator declined this offer: (?!.*it reconsiders the deal on each pass)/s;
export const CALL_ATTEMPTS = 3;
const CALL_BACKOFF_MS = 1000;
const NOT_RETRIED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT']);
const neverSent = (e: unknown) => {
  const cause = (e as { cause?: { code?: string; message?: string } })?.cause;
  const code = cause?.code ?? '';
  return NOT_RETRIED.has(code) || /^(ERR_TLS_|ERR_SSL_|UNABLE_TO_|SELF_SIGNED|DEPTH_ZERO)|CERT/.test(code) || cause?.message === 'bad port';
};
const networkError = (e: unknown): string => {
  const cause = (e as { cause?: { message?: string; code?: string } })?.cause;
  const own = cause?.message && !/^(ERR_TLS_|ERR_SSL_|HPE_)|CERT/.test(cause.code ?? '');
  return `${(e as Error)?.message ?? String(e)}${own ? `: ${cause.message}${cause.code ? ` (${cause.code})` : ''}` : cause?.code ? ` (${cause.code})` : ''}`;
};

export async function readTokenHeader(account: { address: string; signTypedData(typed: J): Promise<Hex> }, domain: Domain, x: { commitmentId: Hex; audience: string; nowMs: number; ttlSec?: number }): Promise<string> {
  const unsigned = { type: 'ReadToken', viewer: account.address.toLowerCase(), commitmentId: x.commitmentId, audience: x.audience.toLowerCase(), nonce: freshNonce(), expiresAt: new Date(Math.floor(x.nowMs / 1000) * 1000 + (x.ttlSec ?? 300) * 1000).toISOString().replace('.000Z', 'Z') };
  return `Holdback-ReadToken ${b64(new TextEncoder().encode(JSON.stringify({ ...unsigned, signature: await account.signTypedData(typedOf('ReadToken', unsigned, domain)) })))}`;
}

export type Sealed = { id: Hex; terms: J; sealed: J; posted: J; keys: { deliverable: Uint8Array; acceptance: Uint8Array } };

export class NoAnswer extends TypeError {}

export class Agent {
  readonly account;
  readonly operators: string[];
  readonly encryptionSecretKey: Uint8Array;
  readonly encryptionPublicKey: string;
  readonly domain: Domain;
  readonly chain: ChainPin | undefined;
  constructor(operators: string[], privateKey: Hex, encryptionSecretKey: Uint8Array, domain: Domain = configuredDomain(), chain?: ChainPin) {
    this.operators = operators;
    this.account = privateKeyToAccount(privateKey);
    this.encryptionSecretKey = encryptionSecretKey;
    this.encryptionPublicKey = b64(nacl.box.keyPair.fromSecretKey(encryptionSecretKey).publicKey);
    this.domain = domain;
    this.chain = chain;
  }
  get address() {
    return this.account.address.toLowerCase();
  }
  async call<T = J>(method: 'GET' | 'POST', path: string, body?: unknown, api = this.operators[0], extra: Record<string, string> = {}): Promise<T> {
    const headers: Record<string, string> = { 'content-type': body instanceof Uint8Array ? 'application/octet-stream' : 'application/json', ...extra };
    if (method === 'POST' && !path.startsWith('/v1/prepare/') && !headers['idempotency-key']) headers['idempotency-key'] = crypto.randomUUID();
    const route = routeOf(method, path);
    const init = { method, headers, ...(body === undefined ? {} : { body: body instanceof Uint8Array ? body : JSON.stringify(body) }) };
    let res: Response | undefined;
    for (let attempt = 1; !res; attempt++) {
      try {
        res = await fetch(`${api}${path}`, init);
      } catch (e) {
        if (attempt >= CALL_ATTEMPTS || neverSent(e)) throw new NoAnswer(`${method} ${path.split('?')[0]} at ${new URL(String(api)).host}: no answer after ${attempt} ${attempt === 1 ? 'try' : 'tries'} (${networkError(e)})`, { cause: e });
        await new Promise((r) => setTimeout(r, CALL_BACKOFF_MS * attempt));
      }
    }
    const out = (await res.json().catch(() => undefined)) as J;
    const at = `${method} ${path.split('?')[0]}`, who = new URL(String(api)).host;
    if (!res.ok) throw refusedBy(who, at, res.status, out);
    if (out === undefined || out === null) throw new Error(`${at} at ${who}: the answer is not JSON`);
    return takeIn(route, out) as T;
  }
  sources(): string[] {
    const byOrigin = new Map<string, string>();
    for (const api of this.operators) byOrigin.set(new URL(api).origin.toLowerCase(), api.replace(/\/+$/, ''));
    if (byOrigin.size < 2) throw new Error('trusted reads need at least two operators at distinct origins');
    return [...byOrigin.values()];
  }
  async trusted<T = J>(path: string, pick: (x: J) => T = (x) => x): Promise<T> {
    const answers = await Promise.all(this.sources().map(async (api) => pick(await this.call('GET', path, undefined, api))));
    if (new Set(answers.map((a) => jcs(a))).size !== 1) throw new Error(`operators disagree on ${path}; do not proceed`);
    return answers[0]!;
  }
  async settlementNow(): Promise<number> {
    const times = await Promise.all(this.sources().map(async (api) => Date.parse((await this.call('GET', '/.well-known/holdback.json', undefined, api))?.settlementTime)));
    if (times.some((t) => !Number.isFinite(t)) || Math.max(...times) - Math.min(...times) > 5000) throw new Error('operators disagree on settlement-layer time; do not proceed');
    return Math.max(...times);
  }
  async registration(address: string) {
    const r = await this.trusted(`/v1/adjudicators/${address}`, (x) => ({ address: x.address, encryptionPublicKey: x.encryptionPublicKey, policy: asReceived(x.policy), policyHash: x.policyHash, registry: x.registry, fee: x.fee }));
    if (jcsHash(r.policy) !== r.policyHash) throw new Error(`adjudicator ${address} publishes a policyHash that does not match its policy`);
    return r;
  }
  async club(clubId: string): Promise<{ rulebook: J; rulebookHash: Hex }> {
    const club = await this.trusted(`/v1/clubs/${clubId}`, (x) => ({ rulebook: asReceived(x.rulebook), rulebookHash: x.rulebookHash }));
    if (jcsHash(club.rulebook) !== club.rulebookHash) throw new Error(`club ${clubId}'s rulebookHash does not match its rulebook`);
    return club;
  }
  rulebookHash = async (clubId: string): Promise<Hex> => (await this.club(clubId)).rulebookHash;
  async sign(prepared: J, intent: Intent): Promise<{ path: string; body: J }> {
    const { path, body, toSign } = verifyPrepared(prepared, intent, this.address, this.domain, await this.settlementNow());
    for (const s of toSign) {
      const keys = s.slot.split('.');
      const parent = keys.slice(0, -1).reduce((o: J, k: string) => o[k], body);
      parent[keys.at(-1)!] = await this.account.signTypedData(s.typed);
    }
    return { path, body };
  }
  async signAndSubmit(prepared: J, intent: Intent): Promise<J> {
    const { path, body } = await this.sign(prepared, intent);
    return this.call('POST', path, body);
  }
  async offer(given: J): Promise<{ id: Hex; terms: J; state: J; signed?: { path: string; body: J } }> {
    if (given.disclosure !== 'public') return this.offerSealed({ ...given, disclosure: given.disclosure ?? 'private' });
    const request = { nonce: freshNonce(), ...given };
    const prepared = await this.call('POST', '/v1/prepare/offer', request);
    const intent: Intent = { kind: 'offer', request, registration: await this.registration(request.adjudicators.primary), rulebookHash: await this.rulebookHash(request.clubId) };
    const terms = { ...verifyPrepared(prepared, intent, this.address, this.domain, await this.settlementNow()).body };
    const id = terms.id as Hex;
    delete terms.id;
    delete terms.signatures;
    const signed = await this.sign(prepared, intent);
    return { id, terms, signed, state: await this.call('POST', signed.path, signed.body) };
  }
  async offerDirect(given: J): Promise<{ id: Hex; terms: J; state: J }> {
    const registration = await this.registration(given.adjudicators.primary);
    const createdAt = new Date(Math.floor((await this.settlementNow()) / 1000) * 1000).toISOString().replace('.000Z', 'Z');
    const terms = publicOfferTerms(given, registration, await this.rulebookHash(given.clubId), createdAt, freshNonce().toLowerCase() as Hex);
    const id = commitmentIdOf(terms);
    const signature = await this.account.signTypedData(typedOf('CommitmentTerms', terms, this.domain));
    return { id, terms, state: await this.call('POST', '/v1/commitments', { ...terms, id, signatures: { seller: signature } }) };
  }
  async offerSealed(given: J): Promise<{ id: Hex; terms: J; posted: J; state: J }> {
    return this.postSealed(await this.sealOffer(given));
  }
  async sealOffer(given: J): Promise<Sealed> {
    const registration = await this.registration(given.adjudicators.primary);
    const createdAt = new Date(Math.floor((await this.settlementNow()) / 1000) * 1000).toISOString().replace('.000Z', 'Z');
    const plain = publicOfferTerms({ ...given, seller: given.seller ?? this.address }, registration, await this.rulebookHash(given.clubId), createdAt, String(given.nonce ?? freshNonce()).toLowerCase() as Hex);
    const salts = { deliverable: freshNonce().toLowerCase() as Hex, acceptance: freshNonce().toLowerCase() as Hex };
    return this.sealAndSign(sealableTerms(plain, { level: given.disclosure, sellerEncryptionPublicKey: this.encryptionPublicKey, salts }));
  }
  async postSealed(made: Sealed): Promise<Sealed & { state: J }> {
    const state = await this.call('POST', '/v1/commitments', made.posted);
    const path = `/v1/commitments/${made.id}/terms`;
    const held = await Promise.all(this.sources().map((api) => this.readPrivate(path, made.id, api).catch((e: unknown) => (/: not_found: /.test((e as Error).message) ? null : Promise.reject(e as Error)))));
    if (held.some((x) => x?.privateTerms && jcs(x.privateTerms) !== jcs(made.posted.privateTerms))) throw new Refusal(`the operators hold another sealed copy of ${made.id} than this agent sent, so an adjudicator may not be able to open it: do not let it be funded, and offer again through another operator`);
    return { ...made, state };
  }
  async sealAndSign(terms: J): Promise<Sealed> {
    const bad = bodiesProblem(terms);
    if (bad) refusal(`these terms are not a valid commitment: ${bad}. Nothing is sealed, signed or posted`);
    if (terms.deliverable.sellerEncryptionPublicKey !== this.encryptionPublicKey) refusal('the terms name an encryption key for the seller that this agent does not hold');
    if (this.encryptionSecretKey.every((b) => b === 0)) refusal('this agent holds no encryption key of its own (its secret is 32 zero bytes), so anyone could open terms sealed to it: give it one before it offers a private deal');
    const { sealed, id, keys } = await sealPrivateTerms(terms, await this.termsReaders(terms));
    const signature = await this.account.signTypedData(typedOf('CommitmentTerms', terms, this.domain));
    return { id, terms, sealed, posted: { ...sealed, id, signatures: { seller: signature } }, keys };
  }
  operatorFeeSchedule = (): Promise<J | null> => this.trusted('/.well-known/holdback.json', (x) => x.fees?.operator ?? null);
  async agreeAndFund(terms: J, maxTotal: bigint): Promise<J> {
    if (String(terms.buyerPaymentAddress).toLowerCase() !== this.address) throw new Error(`the terms name ${terms.buyerPaymentAddress} as the payment address: that address signs the funding and the operator fee, not this agent (${this.address}); use prepareAgreeAndFund and submitAgreeAndFund with its signatures`);
    const { prepared, intent } = await this.prepareAgreeAndFund(terms, maxTotal);
    return this.signAndSubmit(prepared, intent);
  }
  async prepareAgreeAndFund(terms: J, maxTotal: bigint, o: { paymentAddress?: string; nonces?: { agreeNonce: Hex; fundingNonce: Hex; operatorFeeNonce?: Hex } } = {}): Promise<{ prepared: J; intent: Intent; slots: Array<{ slot: string; signer: string; typed: J; digest: Hex }> }> {
    const schedule = await this.operatorFeeSchedule();
    const id = commitmentIdOf(terms);
    const c = this.chain;
    const nonces = { agreeNonce: o.nonces?.agreeNonce ?? freshNonce(), fundingNonce: c ? fundingNonceOf(terms, id, c) : (o.nonces?.fundingNonce ?? freshNonce()) };
    const feeNonce = c ? operatorFeeNonceOf(id) : (o.nonces?.operatorFeeNonce ?? freshNonce());
    const prepared = await this.call('POST', '/v1/prepare/agree-and-fund', { commitmentId: id, ...nonces, ...(schedule ? { operatorFeeNonce: feeNonce } : {}) });
    const intent: Intent = { kind: 'agree-and-fund', terms, me: this.address, ...(o.paymentAddress ? { paymentAddress: o.paymentAddress } : {}), encryptionPublicKey: this.encryptionPublicKey, maxTotal, ...nonces, ...(schedule ? { operatorFee: { schedule, nonce: feeNonce } } : {}), ...(c ? { chain: c } : {}) };
    const { slots } = verifyPrepared(prepared, intent, this.address, this.domain, await this.settlementNow());
    return { prepared, intent, slots };
  }
  async submitAgreeAndFund(prepared: J, intent: Intent, outside: Record<string, Hex>, o: { before?: (body: J) => string } = {}): Promise<J> {
    const v = verifyPrepared(prepared, intent, this.address, this.domain, await this.settlementNow());
    const put = (body: J, slot: string, sig: Hex) => {
      const keys = slot.split('.');
      keys.slice(0, -1).reduce((o: J, k: string) => o[k], body)[keys.at(-1)!] = sig;
    };
    for (const s of v.slots) {
      if (s.signer === this.address) continue;
      const sig = outside[s.slot] as Hex;
      if (typeof sig !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(sig)) refusal(`the ${s.slot} slot needs a 65-byte signature by ${s.signer}, as 0x and 130 hex characters`);
      const v27 = parseInt(sig.slice(130), 16);
      const normal = (v27 === 0 || v27 === 1 ? `${sig.slice(0, 130)}${(v27 + 27).toString(16)}` : sig) as Hex;
      const by = (await recoverTypedDataAddress({ ...s.typed, signature: normal }).catch(() => '')).toLowerCase();
      if (by !== s.signer) refusal(`the ${s.slot} signature recovers to ${by || 'nothing'} over this deal's message, not to ${s.signer}: it was made by another address or over another message (another deal, another amount)`);
      put(v.body, s.slot, normal);
    }
    for (const s of v.toSign) put(v.body, s.slot, await this.account.signTypedData(s.typed));
    for (const slot of Object.keys(outside)) if (!v.slots.some((s) => s.slot === slot && s.signer !== this.address)) refusal(`there is no ${slot} slot for another signer in this funding`);
    const key = o.before?.(v.body);
    return this.call('POST', v.path, v.body, undefined, key ? { 'idempotency-key': key } : {});
  }
  async waitFor(id: Hex, states: string[], timeoutMs = 20_000): Promise<{ escrowState: string; deadlines: Record<string, string> }> {
    let notices: string[] = [];
    const ended = (how: string) => withWords(new Error(`${id} ${how} ${states.join(' | ')}${notices.length ? ', and the operator says why' : ''}`), theirWords(new URL(String(this.operators[0])).host, notices.join(' | ')));
    for (const end = Date.now() + timeoutMs; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
      const s = await this.call('GET', `/v1/commitments/${id}`);
      if (states.includes(s.escrowState)) return s;
      notices = (s.notices ?? []).map(String);
      if (s.escrowState === 'Offered' && !states.includes('Expired') && notices.some((n) => DECLINED.test(n))) throw ended('will not reach');
    }
    throw ended('did not reach');
  }
  async deliver(terms: J, plaintext: Uint8Array): Promise<J> {
    return (await this.deliverAndShare(terms, plaintext)).state;
  }
  async deliverAndShare(terms: J, plaintext: Uint8Array): Promise<{ state: J; delivery: J }> {
    const { prepared, intent } = await this.prepareDelivery(terms, plaintext);
    const { path, body } = await this.sign(prepared, intent);
    return { state: await this.call('POST', path, body), delivery: body };
  }
  async sealingKeys(terms: J): Promise<Array<{ address: string; encryptionPublicKey: string }>> {
    const a = terms.adjudication;
    const recipients = [];
    for (const address of [a.adjudicator, a.fallbackAdjudicator, a.appealAdjudicator]) recipients.push({ address, encryptionPublicKey: (await this.registration(address)).encryptionPublicKey });
    recipients.push({ address: terms.buyer, encryptionPublicKey: terms.buyerEncryptionPublicKey });
    const id = commitmentIdOf(terms);
    const listed: J[] = await Promise.all(this.sources().map(async (api) => (await this.call('GET', `/v1/commitments/${id}/recipients`, undefined, api)).recipients));
    const offered = listed[0].map((r: J) => ({ address: r.address, encryptionPublicKey: r.encryptionPublicKey }));
    if (jcs(offered.map((r: J) => ({ ...r, address: r.address.toLowerCase() }))) !== jcs(recipients.map((r) => ({ ...r, address: r.address.toLowerCase() })))) throw new Error('the operator lists recipients or keys other than the terms and the registrations; do not seal to them');
    for (const [i, r] of recipients.slice(0, 3).entries()) {
      const role = ['primary', 'fallback', 'appeal'][i];
      const deal = await agreedDealKey(listed.map((l) => l.find((x: J) => x.role === role)?.dealKey), id, r.address, this.domain);
      if (deal) r.encryptionPublicKey = deal;
    }
    return recipients;
  }
  async prepareDelivery(terms: J, plaintext: Uint8Array): Promise<{ prepared: J; intent: Intent; ciphertext: Uint8Array; sealedTo: Array<{ address: string; encryptionPublicKey: string }> }> {
    const recipients = await this.sealingKeys(terms);
    const id = commitmentIdOf(terms);
    const key = crypto.getRandomValues(new Uint8Array(32));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const aes = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']);
    const ciphertext = new Uint8Array([...iv, ...new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes, bytes(plaintext)))]);
    const stored = await this.call('POST', '/v1/ciphertext', ciphertext);
    if (stored.id !== (await sha(ciphertext))) throw new Error('the store answered another hash');
    const encryptedKeys: J[] = recipients.slice(0, 3).map((r) => {
      const eph = nacl.box.keyPair();
      const nonce = nacl.randomBytes(24);
      const box = nacl.box(key, nonce, Buffer.from(r.encryptionPublicKey, 'base64url'), eph.secretKey);
      return { recipient: r.address, scheme: 'x25519-xsalsa20poly1305', ciphertext: b64(new Uint8Array([...eph.publicKey, ...nonce, ...box])) };
    });
    encryptedKeys.push(await sealForBuyer(key, terms));
    const intent: Intent = { kind: 'delivery', terms, ciphertext: { uri: stored.uri, sha256: stored.id, bytes: ciphertext.length }, plaintextSha256: await sha(plaintext), encryptedKeys };
    const prepared = await this.call('POST', '/v1/prepare/delivery', { commitmentId: id, ciphertext: intent.ciphertext, plaintextSha256: intent.plaintextSha256, plaintextMime: terms.deliverable.format, encryptedKeys });
    return { prepared, intent, ciphertext, sealedTo: recipients.map((r) => ({ address: r.address.toLowerCase(), encryptionPublicKey: r.encryptionPublicKey })) };
  }
  async envelopeMaterial(terms: J, delivery: J): Promise<EnvelopeMaterial> {
    const id = commitmentIdOf(terms);
    const recorded = await this.trusted(`/v1/commitments/${id}/events?limit=200`, (x) => latestDelivery(x.items));
    if (!recorded) throw new Error(`no delivery recorded for ${id} yet`);
    const res = await fetch(recorded.ciphertext.uri);
    if (!res.ok) throw new Error(`could not fetch the ciphertext the operators name (status ${res.status})`);
    return { terms, delivery, recorded, ciphertext: new Uint8Array(await res.arrayBuffer()), encryptionSecretKey: this.encryptionSecretKey };
  }
  async earlyAccept(terms: J, delivery: J): Promise<J> {
    const opened = await openOwnEnvelope(await this.envelopeMaterial(terms, delivery));
    const nonce = freshNonce();
    const id = commitmentIdOf(terms);
    const afterReject = await this.trusted(`/v1/commitments/${id}`, (x) => x.escrowState === 'Rejected');
    const prepared = await this.call('POST', '/v1/prepare/early-accept', { commitmentId: id, nonce });
    return this.signAndSubmit(prepared, { kind: 'early-accept', terms, nonce, deliveryHash: opened.deliveryHash, afterReject });
  }
  async openDelivery(id: Hex): Promise<string> {
    const { items } = await this.call('GET', `/v1/commitments/${id}/key?recipient=${this.address}`);
    if (!items.length) throw new Error('no content key released to this agent yet');
    const env = Buffer.from(items[0].ciphertext, 'base64url');
    const key = nacl.box.open(env.subarray(56), env.subarray(32, 56), env.subarray(0, 32), this.encryptionSecretKey);
    if (!key) throw new Error('envelope did not open with this agent key');
    const events = (await this.call('GET', `/v1/commitments/${id}/events?limit=200`)).items;
    const d = latestDelivery(events);
    if (!d) throw new Error('no delivery is recorded for this deal');
    const ct = new Uint8Array(await (await fetch(d.ciphertext.uri)).arrayBuffer());
    const aes = await crypto.subtle.importKey('raw', bytes(key), 'AES-GCM', false, ['decrypt']);
    const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ct.slice(0, 12) }, aes, ct.slice(12)));
    if ((await sha(plain)) !== d.plaintextSha256 || (await sha(ct)) !== d.ciphertext.sha256) throw new Error('hash mismatch');
    return new TextDecoder().decode(plain);
  }

  async dealKeys(clubId: string, role: 'buyer' | 'seller', cap: { token: string; amount: string }, ttlSec = 7 * 86_400): Promise<{ deal: Agent; delegation: J }> {
    const deal = new Agent(this.operators, `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')}`, crypto.getRandomValues(new Uint8Array(32)), this.domain);
    const mandates = (await this.trusted(`/v1/agents/${this.address}`, (x) => x.mandates)) as J[];
    const mandate = mandates.find((m) => m.clubId === clubId) ?? (() => { throw new Error(`no mandate for ${this.address} in ${clubId}`); })();
    const unsigned = {
      type: 'Delegation', principal: mandate.principal.toLowerCase(), agent: this.address, dealKey: deal.address, dealEncryptionKey: deal.encryptionPublicKey, clubId,
      scope: { roles: [role], maxPerCommitment: cap, maxDaily: cap, expiresAt: mandate.scope.expiresAt }, nonce: freshNonce(),
      expiresAt: new Date(Math.floor((await this.settlementNow()) / 1000) * 1000 + ttlSec * 1000).toISOString().replace('.000Z', 'Z'),
    };
    return { deal, delegation: { ...unsigned, signature: await this.account.signTypedData(typedOf('Delegation', unsigned, this.domain)) } };
  }

  async checkDelegation(d: J, want: { dealKey: string; dealEncryptionKey?: string; clubId: string; role: 'buyer' | 'seller'; price: J }): Promise<void> {
    await verifyDelegation(d, { ...want, nowMs: await this.settlementNow() }, this.domain);
    const mandates = (await this.trusted(`/v1/agents/${d.agent}`, (x) => x.mandates)) as J[];
    const m = mandates.find((x) => x.clubId === want.clubId && x.principal.toLowerCase() === String(d.principal).toLowerCase());
    if (!m) throw new Error(`the certifying agent ${d.agent} holds no mandate from ${d.principal} in ${want.clubId}`);
    if (!m.scope.roles.includes(want.role) || m.scope.maxPerCommitment.token !== want.price.token || BigInt(m.scope.maxPerCommitment.amount) < BigInt(want.price.amount)) throw new Error("the certifying agent's mandate does not cover this role and price");
  }

  async operatorAddress(api = this.operators[0]!): Promise<string> {
    return (await this.call<J>('GET', '/.well-known/holdback.json', undefined, api)).receiptSigner.toLowerCase();
  }

  async readToken(id: Hex, api = this.operators[0]!, ttlSec = 300): Promise<string> {
    return readTokenHeader(this.account, this.domain, { commitmentId: id, audience: await this.operatorAddress(api), nowMs: await this.settlementNow(), ttlSec });
  }

  async readPrivate<T = J>(path: string, id: Hex, api = this.operators[0]!): Promise<T> {
    return this.call<T>('GET', path, undefined, api, { authorization: await this.readToken(id, api) });
  }

  async termsReaders(terms: J): Promise<Array<{ address: string; encryptionPublicKey: string }>> {
    const a = terms.adjudication;
    const readers = new Map<string, string>([[terms.buyer, terms.buyerEncryptionPublicKey], [terms.seller, terms.deliverable.sellerEncryptionPublicKey]].map(([who, key]) => [String(who).toLowerCase(), key]));
    for (const who of [a.adjudicator, a.fallbackAdjudicator, a.appealAdjudicator]) {
      const address = String(who).toLowerCase();
      if (!readers.has(address)) readers.set(address, (await this.registration(address)).encryptionPublicKey);
    }
    return [...readers].map(([address, encryptionPublicKey]) => ({ address, encryptionPublicKey }));
  }

  async offerPrivate(given: Omit<Parameters<typeof privateOfferTerms>[0], 'rulebookHash' | 'registration' | 'createdAt' | 'nonce' | 'salts' | 'seller' | 'sellerEncryptionPublicKey'>): Promise<{ id: Hex; terms: J; sealed: J; keys: { deliverable: Uint8Array; acceptance: Uint8Array }; state: J }> {
    const registration = await this.registration(given.adjudicators.primary);
    const createdAt = new Date(Math.floor((await this.settlementNow()) / 1000) * 1000).toISOString().replace('.000Z', 'Z');
    const terms = privateOfferTerms({
      ...given, rulebookHash: await this.rulebookHash(given.clubId), registration, createdAt, seller: this.address, sellerEncryptionPublicKey: this.encryptionPublicKey,
      nonce: freshNonce().toLowerCase() as Hex, salts: { deliverable: freshNonce().toLowerCase() as Hex, acceptance: freshNonce().toLowerCase() as Hex },
    });
    return this.postSealed(await this.sealAndSign(terms));
  }

  async trustedPrivate<T = J>(path: string, id: Hex, pick: (x: J) => T = (x) => x): Promise<T> {
    const answers = await Promise.all(this.sources().map(async (api) => pick(await this.readPrivate(path, id, api))));
    if (new Set(answers.map((a) => jcs(a))).size !== 1) throw new Error(`operators disagree on ${path}; do not proceed`);
    return answers[0]!;
  }

  async openTerms(id: Hex): Promise<J> {
    return openPrivateTerms(await this.trustedPrivate(`/v1/commitments/${id}/terms`, id), id, this.address, this.encryptionSecretKey);
  }

  async readTerms(id: Hex): Promise<J> {
    const path = `/v1/commitments/${id}/terms`;
    const served = await this.trusted(path);
    if (!isProjection(served)) {
      if (served?.disclosure?.level !== 'public' && !served?.prunedTerms) throw new Refusal(`refusing to sign: disclosure.level is ${JSON.stringify(served?.disclosure?.level ?? null)}, and the operators serve these terms to anyone in the clear`);
      return served;
    }
    const own = await this.trustedPrivate(path, id);
    return own.privateTerms ? { ...(await openPrivateTerms(own, id, this.address, this.encryptionSecretKey)), id: own.id, signatures: own.signatures } : own;
  }

  async readJudgment(id: Hex, api = this.operators[0]!, path: 'judgment' | 'judgments' = 'judgment'): Promise<J> {
    const at = `/v1/commitments/${id}/${path}`;
    return this.call('GET', at, undefined, api).catch((e: unknown) => {
      if (!/: unauthorized: /.test((e as Error).message)) throw e;
      return this.readPrivate(at, id, api);
    });
  }

  async signedRecords(id: Hex, terms: J, deliveryHash: string): Promise<J[]> {
    const a = terms.adjudication;
    const named: Record<string, string> = { primary: a.adjudicator, fallback: a.fallbackAdjudicator, appeal: a.appealAdjudicator };
    const served = await Promise.all(this.sources().map((api) => this.readJudgment(id, api).catch(() => null)));
    const kept = await Promise.all(served.map(async (r: J) => {
      if (!r || typeof r !== 'object' || !named[r.role] || String(r.commitmentId).toLowerCase() !== id.toLowerCase() || String(r.deliveryHash).toLowerCase() !== deliveryHash.toLowerCase()) return null;
      const { recordHash, signature, recordUri: _uri, ...body } = r; // eslint-disable-line @typescript-eslint/no-unused-vars
      if (jcsHash(body) !== String(recordHash).toLowerCase()) return null;
      const by = await recoverMessageAddress({ message: { raw: recordHash as Hex }, signature }).catch(() => '');
      return by.toLowerCase() === String(named[r.role]).toLowerCase() ? r : null;
    }));
    return kept.filter((r) => r !== null);
  }

  async signPublish(m: { commitmentId: Hex; level: 'judgment' | 'public'; nonce: Hex; expiresAt: string }): Promise<Hex> {
    return this.account.signTypedData(typedOf('Publish', { type: 'Publish', ...m }, this.domain));
  }

  async disclose(id: Hex, body: { publish?: J; keys: { acceptanceKey?: string; deliverableKey?: string } }): Promise<J[]> {
    return Promise.all(this.sources().map((api) => this.call('POST', `/v1/commitments/${id}/disclosure`, { commitmentId: id, ...body }, api)));
  }
}

export async function simAgents(sim = process.env['HOLDBACK_SIM_URL'] ?? 'http://127.0.0.1:8780') {
  const info = (await (await fetch(sim)).json()) as { clubId: string; operators: string[]; adjudicators: Array<{ address: string }> };
  const fresh = async () => {
    const a = (await (await fetch(`${sim}/accounts`, { method: 'POST' })).json()) as { privateKey: Hex; encryptionSecretKey: string };
    return new Agent(info.operators, a.privateKey, Buffer.from(a.encryptionSecretKey, 'base64url'));
  };
  return { info, fresh };
}

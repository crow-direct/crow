import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentModule, buyerSigner, encode, verify, type J } from './holdback.ts';

export type Hex = `0x${string}`;
const ID = /^0x[0-9a-f]{64}$/;
const lc = (s: unknown) => String(s ?? '').toLowerCase();
const BEHIND_SEC = 600, AHEAD_SEC = 60;
const WINDOWS = ['offerExpiresInSec', 'fundWithinSec', 'deliverWithinSec', 'judgeWithinSec', 'fallbackWithinSec', 'appealWindowSec', 'appealDecideSec', 'rejectGraceSec'] as const;

export function fillDefaults(node: J, scope: J): J {
  if (typeof node === 'string') {
    const whole = /^\{\{(\w+)\}\}$/.exec(node);
    if (whole && scope && Object.hasOwn(scope, whole[1]!)) return scope[whole[1]!];
    return node.replace(/\{\{(\w+)\}\}/g, (m, k) => (scope && Object.hasOwn(scope, k) ? String(scope[k]) : m));
  }
  if (Array.isArray(node)) return node.map((x) => fillDefaults(x, scope));
  if (node && typeof node === 'object') return Object.fromEntries(Object.entries(node).map(([k, x]) => [k, fillDefaults(x, scope)]));
  return node;
}

export interface VaultBuyerOptions {
  v: J;
  operators: string[];
  vault: string;
  module: string;
  chainId: number;
  agentKey: Hex;
  dealSecret: string;
  store: string;
  expect: J;
  /** The seller's signing address as the seller gave it by its own channel (CROW_SELLER): an offer signed by any other key is refused. */
  seller?: string;
  moduleAbi: J[];
  log: (line: string) => void;
}

export interface Purchase {
  dir: string;
  commitmentId?: Hex;
  quote?: J;
  scope?: J;
  shown?: { termsHash: Hex; total: string };
  terms?: J;
  funding?: { tx: Hex; gasUsed: string };
  outcome?: J;
}

export class Refusal extends Error {}
const refuse = (why: string): never => { throw new Refusal(why); };

export class VaultBuyer {
  readonly o: VaultBuyerOptions;
  readonly agentAccount: J;
  #connected?: Promise<{ agent: J; pin: J; vr: J }>;

  constructor(o: VaultBuyerOptions) {
    this.o = o;
    this.agentAccount = o.v.accounts.privateKeyToAccount(o.agentKey);
  }

  connect(): Promise<{ agent: J; pin: J; vr: J }> {
    this.#connected ??= (async () => {
      const vr = await verify();
      const { Agent } = await agentModule();
      const found = (await this.agreed('/.well-known/holdback.json', (x) => x.domain)) as J;
      const pin = vr.knownPins().find((p: J) => p.chain && p.domain.chainId === this.o.chainId && Number(found?.chainId) === this.o.chainId && lc(p.domain.verifyingContract) === lc(found?.verifyingContract) && p.domain.version === found?.version);
      if (!pin) refuse(`the operators serve ${vr.servedDomain(found, vr.knownPins())}, not one pinned for chain ${this.o.chainId}`);
      const agent = new Agent(this.o.operators, this.o.agentKey, new Uint8Array(Buffer.from(this.o.dealSecret, 'base64url')), pin.domain, pin.chain);
      agent.account = { address: this.o.vault, signTypedData: () => refuse('the vault signs only through vault-buy') };
      return { agent, pin, vr };
    })();
    return this.#connected;
  }

  async publicKey(): Promise<string> {
    const { agent } = await this.connect();
    return agent.encryptionPublicKey;
  }

  async agreed<T>(path: string, pick: (x: J) => T): Promise<T> {
    const got = await Promise.all(this.o.operators.map(async (api) => {
      const res = await fetch(`${api}${path}`, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`GET ${path} at ${new URL(api).host} answered ${res.status}`);
      return pick(await res.json());
    }));
    const vr = await verify();
    if (new Set(got.map((g) => vr.jcs(g))).size !== 1) throw new Error(`the operators disagree on ${path}: do not proceed`);
    return got[0]!;
  }

  purchases(): Purchase[] {
    if (!existsSync(this.o.store)) return [];
    return readdirSync(this.o.store).filter((d) => d.startsWith('v-') && existsSync(join(this.o.store, d, 'deal.json'))).sort()
      .map((d) => ({ ...(JSON.parse(readFileSync(join(this.o.store, d, 'deal.json'), 'utf8')) as Purchase), dir: join(this.o.store, d) }));
  }

  save(p: Purchase): void {
    const file = join(p.dir, 'deal.json');
    writeFileSync(`${file}.tmp`, `${JSON.stringify(p, null, 2)}\n`, { mode: 0o600 });
    chmodSync(`${file}.tmp`, 0o600);
    renameSync(`${file}.tmp`, file);
  }

  newPurchase(): Purchase {
    mkdirSync(this.o.store, { recursive: true, mode: 0o700 });
    const dir = join(this.o.store, `v-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`);
    mkdirSync(dir, { mode: 0o700 });
    const p: Purchase = { dir };
    this.save(p);
    return p;
  }

  async mandate(): Promise<{ held: boolean; granted?: J }> {
    const read = async () => {
      const res = await Promise.all(this.o.operators.map((api) => fetch(`${api}/v1/agents/${this.o.vault}`, { signal: AbortSignal.timeout(20_000) })));
      if (res.every((r) => r.status === 404)) return [] as J[];
      return this.agreed(`/v1/agents/${this.o.vault}`, (x) => (Array.isArray(x?.mandates) ? x.mandates.map((m: J) => ({ clubId: m.clubId, roles: m.scope?.roles })) : []));
    };
    const mandates = await read();
    const club = this.o.expect?.clubId ?? (await this.agreed('/.well-known/holdback.json', (x) => x?.demo?.clubId ?? null));
    if ((mandates as J[]).some((m) => m.clubId === club && (m.roles ?? []).includes('buyer'))) return { held: true };
    const res = await fetch(`${this.o.operators[0]}/v1/faucet`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify({ address: this.o.vault, amount: '1' }) });
    const out = (await res.json().catch(() => null)) as J;
    if (!res.ok) throw new Error(`the vault ${this.o.vault} holds no buyer mandate in the demo club, and the faucet answered ${res.status}: ${String(out?.detail ?? '').replace(/[^\x20-\x7e]/g, '?').slice(0, 200)}`);
    return { held: false, granted: out?.granted ?? null };
  }

  async quote(p: Purchase, url: string, scope: unknown, credential?: string): Promise<J> {
    const u = new URL(url);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname))) refuse(`the quote URL must be https (or http on this machine), not ${u.protocol}//${u.hostname}`);
    const sentAt = Date.now();
    const res = await fetch(url, {
      method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID(), ...(credential ? { authorization: `Bearer ${credential}` } : {}) },
      body: JSON.stringify({ buyer: this.o.vault, buyerEncryptionPublicKey: await this.publicKey(), buyerPaymentAddress: this.o.vault, scope }),
      signal: AbortSignal.timeout(120_000),
    });
    if (res.status >= 300 && res.status < 400) refuse(`the seller's quote route answered ${res.status}, a redirect: nothing is followed`);
    const q = (await res.json().catch(() => null)) as J;
    if (!res.ok || !q) throw new Error(`the seller's quote route answered ${res.status}${typeof q?.detail === 'string' ? `: ${q.detail.replace(/[^\x20-\x7e]/g, '?').slice(0, 200)}` : ''}`);
    const id = lc(q.commitmentId) as Hex;
    if (!ID.test(id)) refuse("the seller's quote names no commitment ID");
    p.commitmentId = id;
    p.quote = { commitmentId: id, price: q.price, fees: q.fees ?? null, expiresAt: q.expiresAt, sentAt: new Date(sentAt).toISOString(), ...(q.sealed ? { sealed: q.sealed } : {}) };
    p.scope = scope;
    this.save(p);
    return p.quote;
  }

  /** A private deal's sealed offer, as its seller's quote carried it: the operators serve it only for a signature a vault cannot give. */
  sealedOffer(id: Hex): J | undefined {
    return this.purchases().find((p) => p.commitmentId === id)?.quote?.sealed;
  }

  async contract(id: Hex): Promise<J> {
    const { agent, vr } = await this.connect();
    const served = (await agent.trusted(`/v1/commitments/${id}/terms`)) as J;
    if (!vr.isProjection(served)) return served;
    const sealed = this.sealedOffer(id) ?? refuse('this deal is private, and its quote carried no sealed offer: the operators serve a private contract only for a signature by its buyer, which a vault cannot give. Ask the seller for a quote that carries it (its answer\'s sealed field), or for a public offer');
    return { ...(await vr.openPrivateTerms(sealed, id, this.o.vault, agent.encryptionSecretKey)), id: sealed.id, signatures: sealed.signatures };
  }

  async served(id: Hex, o: { sentAt?: string; defaults?: J; scope?: J } = {}): Promise<{ terms: J; offer: J }> {
    const { agent, pin, vr } = await this.connect();
    const { id: servedId, signatures, ...terms } = await this.contract(id);
    const bodies = vr.agreedBodies(terms);
    if (vr.commitmentIdOf(terms) !== id || lc(servedId) !== id) refuse('the commitment ID does not match the terms the operators serve');
    const signer = await this.o.v.recoverTypedDataAddress({ ...vr.typedOf('CommitmentTerms', terms, agent.domain), signature: signatures?.seller }).catch(() => '');
    if (lc(signer) !== lc(terms.seller)) refuse("the seller's signature does not recover to the seller in the terms");
    if (lc(terms.buyer) !== this.o.vault) refuse(`the terms name ${terms.buyer} as the buyer, not the vault ${this.o.vault}`);
    if (lc(terms.buyerPaymentAddress) !== this.o.vault) refuse(`the terms name ${terms.buyerPaymentAddress} as the payment address, not the vault ${this.o.vault}`);
    if (terms.buyerEncryptionPublicKey !== agent.encryptionPublicKey) refuse('the terms seal the work to a key other than the deal key');
    const price = terms.price, adj = terms.adjudication.fee;
    if (lc(price.token) !== lc(pin.token.id) || lc(adj.token) !== lc(pin.token.id) || lc(terms.settlement?.token) !== lc(pin.token.id)) refuse(`the price, the fee and the settlement are not all in ${pin.token.id} (${pin.token.symbol})`);
    const found = await agent.trusted('/.well-known/holdback.json', (x: J) => ({ club: x.demo?.clubId ?? null, modes: Array.isArray(x.settlementModes) ? x.settlementModes : [] }));
    const e = this.o.expect ?? {};
    if (lc(terms.clubId) !== lc(e.clubId ?? found.club)) refuse(`clubId is ${terms.clubId}, not ${e.clubId ?? found.club}`);
    if (!(e.settlementMode ? [e.settlementMode] : found.modes).includes(terms.settlement?.mode)) refuse(`settlement.mode is ${terms.settlement?.mode}, not one the operators list`);
    const release = terms.settlement?.release;
    if (release !== (e.release ?? 'on_decision_and_key')) refuse(`settlement.release is ${String(release ?? 'none').replace(/[^\x20-\x7e]/g, '?').slice(0, 40)}, not ${e.release ?? 'on_decision_and_key'}: without the key committed in the delivery, the vault could pay for work it cannot open. Accept another rule with CROW_EXPECT.release`);
    const { rulebookHash } = await agent.club(terms.clubId);
    if (lc(terms.rulebookHash) !== lc(rulebookHash)) refuse('rulebookHash is not the one every operator serves for the club');
    const a = terms.adjudication;
    const reg = await agent.registration(a.adjudicator);
    if (a.policyId !== reg.policy?.id || lc(a.policyHash) !== lc(reg.policyHash) || lc(a.registryHash) !== lc(reg.registry?.hash)) refuse("the policy or registry is not the primary adjudicator's as every operator serves it");
    if (this.o.seller !== undefined && lc(terms.seller) !== lc(this.o.seller)) refuse(`seller is ${lc(terms.seller)}, not the expected ${lc(this.o.seller)} (CROW_SELLER): another key signed this offer. The address you expect is the one the seller gave you by its own channel; an offer signed by any other key is a copy`);
    for (const [field, got] of [['seller', terms.seller], ['sellerPayoutAddress', terms.sellerPayoutAddress], ['policyId', a.policyId], ['policyHash', a.policyHash], ['registryHash', a.registryHash], ['rulebookHash', terms.rulebookHash]] as const) {
      if (e[field] !== undefined && lc(e[field]) !== lc(got)) refuse(`${field} is ${got}, not the expected ${e[field]} (CROW_EXPECT.${field})`);
    }
    if (e.adjudicators !== undefined) {
      const want = e.adjudicators;
      if (lc(want.primary) !== lc(a.adjudicator) || lc(want.fallback) !== lc(a.fallbackAdjudicator) || lc(want.appeal) !== lc(a.appealAdjudicator)) refuse('the adjudicators are not the expected ones (CROW_EXPECT.adjudicators)');
    }
    const schedule = await agent.operatorFeeSchedule();
    const operatorFee = schedule ? vr.operatorFeeOf(price, schedule) : 0n;
    if (operatorFee !== 0n) refuse(`the operators charge an operator fee of ${operatorFee} base units: the vault's module pays the hold only, so this deal cannot be paid from the vault`);
    const at = (x: unknown) => Date.parse(String(x)) / 1000;
    const created = at(terms.createdAt), now = Date.now() / 1000;
    if (!Number.isFinite(created)) refuse(`createdAt is ${terms.createdAt}, not a date`);
    if (o.sentAt !== undefined && (created - now > AHEAD_SEC || now - created > BEHIND_SEC)) refuse(`createdAt is ${terms.createdAt}, not within ${BEHIND_SEC} s behind and ${AHEAD_SEC} s ahead of this machine's clock: ask the seller for a fresh quote`);
    if (o.sentAt !== undefined && created < at(o.sentAt) - BEHIND_SEC) refuse(`the offer is dated ${terms.createdAt}, before this quote was asked for at ${o.sentAt}: it was not made for this quote`);
    const t = terms.timing;
    const windows: Record<string, number> = {
      offerExpiresInSec: at(t.offerExpiresAt) - created, fundWithinSec: at(t.fundBy) - created, deliverWithinSec: at(t.deliverBy) - created,
      judgeWithinSec: at(t.judgeBy) - at(t.deliverBy), fallbackWithinSec: at(t.fallbackBy) - at(t.judgeBy), appealWindowSec: t.appealWindowSec, appealDecideSec: t.appealDecideSec, rejectGraceSec: t.rejectGraceSec,
    };
    const { fromNow, differencesOf } = await buyerSigner();
    const timeline = Object.fromEntries(['createdAt', 'offerExpiresAt', 'fundBy', 'deliverBy', 'judgeBy', 'fallbackBy'].map((k) => { const v = k === 'createdAt' ? terms.createdAt : t[k]; return [k, { at: v, fromNow: fromNow(at(v) - now) }]; }));
    let differences: J[] | undefined;
    if (o.defaults !== undefined) {
      const d = fillDefaults(o.defaults, o.scope ?? {});
      const defaults = { deliverable: d.deliverable ?? {}, checks: Array.isArray(d.checks) ? d.checks : [], timing: { rejectGraceSec: 0, ...Object.fromEntries(WINDOWS.filter((w) => d.timing?.[w] !== undefined).map((w) => [w, d.timing[w]])) }, ...(d.rubric ? { rubric: d.rubric } : {}), ...(d.maxSubmissions !== undefined ? { maxSubmissions: d.maxSubmissions } : {}) };
      differences = differencesOf(defaults, { deliverable: bodies.deliverable, checks: bodies.acceptance.deterministicChecks, rubric: bodies.acceptance.rubric, fees: { adjudication: adj }, windows, maxSubmissions: t.maxSubmissions, adjudicators: { primary: a.adjudicator, fallback: a.fallbackAdjudicator, appeal: a.appealAdjudicator } });
    }
    const hold = BigInt(price.amount) + BigInt(adj.amount);
    const offer = {
      commitmentId: id, seller: lc(terms.seller), buyer: this.o.vault, paidFrom: this.o.vault, price, fees: { adjudication: adj, operator: { token: price.token, amount: '0' }, total: { token: price.token, amount: hold.toString() } },
      deliverable: bodies.deliverable, checks: bodies.acceptance.deterministicChecks, rubric: bodies.acceptance.rubric, deadlines: terms.timing, disclosure: terms.disclosure,
      adjudicators: { primary: a.adjudicator, fallback: a.fallbackAdjudicator, appeal: a.appealAdjudicator }, sellerPayoutAddress: lc(terms.sellerPayoutAddress),
      settlement: { mode: terms.settlement?.mode, ...(terms.settlement?.release === undefined ? {} : { release: terms.settlement.release }) }, remedy: terms.remedy, token: pin.token, timeline, ...(differences ? { differences } : {}),
    };
    return { terms, offer };
  }

  async termsHash(terms: J): Promise<Hex> {
    const { vr } = await this.connect();
    return vr.jcsHash(terms);
  }

  async untilAll(id: Hex, states: string[], timeoutMs: number): Promise<string[]> {
    const end = Date.now() + timeoutMs;
    let seen: string[] = [];
    for (;;) {
      seen = await Promise.all(this.o.operators.map(async (o) => { try { return String(((await (await fetch(`${o}/v1/commitments/${id}`, { signal: AbortSignal.timeout(20_000) })).json()) as J).escrowState); } catch { return 'unknown'; } }));
      if (seen.every((s) => states.includes(s))) return seen;
      if (Date.now() > end) throw new Error(`${id} is ${seen.join(' / ')} after ${Math.round(timeoutMs / 1000)} s, waiting for ${states.join(' or ')}`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  async refundAt(id: Hex): Promise<string | null> {
    const { agent } = await this.connect();
    return (await agent.trusted(`/v1/commitments/${id}`, (x: J) => x.deadlines?.rejectGraceEndsAt ?? null)) as string | null;
  }

  async fundingArgs(id: Hex, terms: J, total: bigint): Promise<{ args: J[]; agreeDigest: Hex }> {
    const { agent } = await this.connect();
    const enc = await encode();
    const { slots } = await agent.prepareAgreeAndFund(terms, total, { paymentAddress: this.o.vault });
    const agreeSlot = slots.find((s: J) => s.slot === 'signature' && s.typed?.primaryType === 'Agree');
    if (!agreeSlot || lc(agreeSlot.signer) !== this.o.vault) refuse(`the operators prepared no agreement for the vault to sign (${slots.map((s: J) => `${s.slot} by ${s.signer}`).join(', ')})`);
    if (slots.some((s: J) => s.slot === 'operatorFee.signature')) refuse('the operators prepared an operator fee: the vault pays the hold only');
    const ecdsa = await this.agentAccount.signTypedData(agreeSlot.typed);
    const agreeUnsigned = { nonce: agreeSlot.typed.message.nonce, expiresAt: BigInt(agreeSlot.typed.message.expiresAt), signature: '0x' };
    const termsView = enc.termsView(terms);
    const message = this.o.v.encodeFunctionData({ abi: this.o.moduleAbi, functionName: 'agreeMessage', args: [termsView, agreeUnsigned] });
    const wrapped = this.o.v.encodeAbiParameters([{ type: 'address' }, { type: 'bytes' }, { type: 'bytes' }], [this.o.module, message, ecdsa]);
    const events = (await (await fetch(`${this.o.operators[0]}/v1/commitments/${id}/events?limit=200`)).json()) as J;
    const items: J[] = events.items ?? [];
    const sellerSignature = this.sealedOffer(id)?.signatures?.seller ?? items.find((e) => e.type === 'commitment.offered')?.payload?.sellerSignature;
    const acceptance = items.find((e) => e.type === 'adjudicator.accepted')?.payload?.acceptance;
    if (!sellerSignature || !acceptance) throw new Error(`the operators' record has no ${!sellerSignature ? "seller's signature" : "adjudicator's acceptance"} yet`);
    return { args: [termsView, sellerSignature, enc.acceptanceView(acceptance), { ...agreeUnsigned, signature: wrapped }, { signature: `0x${'00'.repeat(65)}` }], agreeDigest: agreeSlot.digest };
  }

  async outcome(id: Hex): Promise<J> {
    const { agent } = await this.connect();
    const state = await agent.trusted(`/v1/commitments/${id}`, (x: J) => x.escrowState);
    const items: J[] = ((await agent.call('GET', `/v1/commitments/${id}/events?limit=200`)) as J).items ?? [];
    const transactions = items.filter((e) => typeof e.payload?.tx === 'string').map((e) => ({ step: e.type, tx: e.payload.tx }));
    let work: string | null = null;
    if (state === 'Released') work = await agent.openDelivery(id);
    else if (state === 'Settled') work = await agent.openDelivery(id).catch(() => null);
    return { outcome: state, transactions, work };
  }
}

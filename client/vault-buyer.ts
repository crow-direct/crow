import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentModule, encode, verify, type J } from './holdback.ts';

export type Hex = `0x${string}`;
const ID = /^0x[0-9a-f]{64}$/;
const ENDED = ['Released', 'Refunded', 'Settled'];
const FUNDED = ['Held', 'Delivered', ...ENDED];
const lc = (s: unknown) => String(s ?? '').toLowerCase();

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
  moduleAbi: J[];
  log: (line: string) => void;
}

export interface Purchase {
  dir: string;
  commitmentId?: Hex;
  quote?: J;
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
      if (!pin) refuse(`the operators serve EIP-712 domain ${JSON.stringify(found)}, not one pinned for chain ${this.o.chainId}`);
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
    const mandates = await this.agreed(`/v1/agents/${this.o.vault}`, (x) => (Array.isArray(x?.mandates) ? x.mandates.map((m: J) => ({ clubId: m.clubId, roles: m.scope?.roles })) : [])).catch(() => [] as J[]);
    const club = await this.agreed('/.well-known/holdback.json', (x) => x?.demo?.clubId ?? null);
    if ((mandates as J[]).some((m) => m.clubId === club && (m.roles ?? []).includes('buyer'))) return { held: true };
    const res = await fetch(`${this.o.operators[0]}/v1/faucet`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify({ address: this.o.vault, amount: '1' }) });
    const out = (await res.json().catch(() => null)) as J;
    if (!res.ok) throw new Error(`the vault ${this.o.vault} holds no buyer mandate in the demo club, and the faucet answered ${res.status}: ${String(out?.detail ?? '').replace(/[^\x20-\x7e]/g, '?').slice(0, 200)}`);
    return { held: false, granted: out?.granted ?? null };
  }

  async quote(p: Purchase, url: string, scope: unknown, credential?: string): Promise<J> {
    const u = new URL(url);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname))) refuse(`the quote URL must be https (or http on this machine), not ${u.protocol}//${u.hostname}`);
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
    p.quote = { commitmentId: id, price: q.price, fees: q.fees ?? null, expiresAt: q.expiresAt };
    this.save(p);
    return p.quote;
  }

  async served(id: Hex): Promise<{ terms: J; offer: J }> {
    const { agent, pin, vr } = await this.connect();
    const { id: servedId, signatures, ...terms } = (await agent.trusted(`/v1/commitments/${id}/terms`)) as J;
    if (terms.disclosure?.level !== 'public') refuse(`disclosure.level is ${JSON.stringify(terms.disclosure?.level ?? null)}, not "public"`);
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
    const { rulebookHash } = await agent.club(terms.clubId);
    if (lc(terms.rulebookHash) !== lc(rulebookHash)) refuse('rulebookHash is not the one every operator serves for the club');
    const a = terms.adjudication;
    const reg = await agent.registration(a.adjudicator);
    if (a.policyId !== reg.policy?.id || lc(a.policyHash) !== lc(reg.policyHash) || lc(a.registryHash) !== lc(reg.registry?.hash)) refuse("the policy or registry is not the primary adjudicator's as every operator serves it");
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
    const hold = BigInt(price.amount) + BigInt(adj.amount);
    const offer = {
      commitmentId: id, seller: lc(terms.seller), buyer: this.o.vault, paidFrom: this.o.vault, price, fees: { adjudication: adj, operator: { token: price.token, amount: '0' }, total: { token: price.token, amount: hold.toString() } },
      deliverable: terms.deliverable, checks: terms.acceptance.deterministicChecks, rubric: terms.acceptance.rubric, deadlines: terms.timing,
      adjudicators: { primary: a.adjudicator, fallback: a.fallbackAdjudicator, appeal: a.appealAdjudicator }, sellerPayoutAddress: lc(terms.sellerPayoutAddress),
      settlement: { mode: terms.settlement?.mode }, remedy: terms.remedy, token: pin.token,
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
    const sellerSignature = items.find((e) => e.type === 'commitment.offered')?.payload?.sellerSignature;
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
    return { outcome: state, transactions, work };
  }
}

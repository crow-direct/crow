import { checkOffer, fund, plain, same, sleep, units, until, type J, type World } from '../../examples/goal-kit.ts';
import { WINDOWS } from '../../examples/negotiate-kit.ts';
import { checkProblem, workProblem } from '../../examples/negotiate-checks.ts';
import { answerTo, Party, readProposal, type Card } from '../../examples/negotiate-parties.ts';
import { agreedBodies } from '../../examples/verify.ts';
import { offerOf, type Offer } from './offers.ts';

type Hex = `0x${string}`;

export interface Contract {
  offer: string;
  price: bigint;
  minutes: number;
  passMark: number;
  deliver: string;
  checks: J[];
  criteria: J[];
}

const MIN_PRICE = 10_000n;
const MAX_DELIVER_CHARS = 3900;

export function tokens(v: unknown): bigint | undefined {
  const m = typeof v === 'string' ? /^([0-9]{1,6})(?:\.([0-9]{1,2}))?$/.exec(v.trim()) : null;
  return m ? BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? '').padEnd(2, '0')) * 10_000n : undefined;
}

export function contractFrom(i: J): Contract | string {
  const offer = offerOf(i?.offer);
  if (!offer) return 'offer must be an ID on the seller\'s card';
  const price = tokens(i.price);
  if (price === undefined) return 'price must be a decimal string such as "1.25"';
  if (!Array.isArray(i.checks)) return 'checks must be a list';
  const checks = i.checks.map((c: J, n: number) => (c && typeof c === 'object' ? { id: `check${n + 1}`, required: true, ...c } : c));
  if (!Array.isArray(i.criteria) || i.criteria.length < 1 || i.criteria.length > 5) return 'criteria must be a list of 1 to 5 things the judges score';
  if (i.criteria.some((c: J) => typeof c !== 'string' || c.trim() === '' || c.length > 300)) return 'each criterion is a sentence of at most 300 characters';
  const share = Math.floor(100 / i.criteria.length);
  const criteria = i.criteria.map((c: string, n: number) => ({ id: `c${n + 1}`, description: c, weight: n === 0 ? 100 - share * (i.criteria.length - 1) : share, anchors: { '0': 'Not met', '2': 'Partly met', '4': 'Fully met' } }));
  const c: Contract = { offer: offer.id, price, minutes: i.deliver_within_minutes, passMark: i.pass_mark, deliver: i.deliver, checks, criteria };
  return malformed(c) ?? c;
}
export function malformed(c: Contract): string | undefined {
  if (c.price < MIN_PRICE) return 'the price must be at least 0.01';
  if (!Number.isSafeInteger(c.minutes) || c.minutes < 31 || c.minutes > 10_080) return 'the delivery time must be a whole number of minutes from 31 to 10080';
  if (!Number.isSafeInteger(c.passMark) || c.passMark < 1 || c.passMark > 400) return 'the pass mark must be a whole number from 1 to 400';
  if (typeof c.deliver !== 'string' || c.deliver.trim() === '') return 'the contract must say what the seller delivers';
  if (Array.from(c.deliver).length > MAX_DELIVER_CHARS) return `what to deliver is at most ${MAX_DELIVER_CHARS} characters`;
  if (!Array.isArray(c.checks) || c.checks.length > 10) return 'there may be at most 10 checks';
  for (const x of c.checks) {
    const wrong = checkProblem(x);
    if (wrong) return `check ${plain(x?.id, 40)}: ${plain(wrong, 200)}`;
  }
  return undefined;
}

const termsOf = (c: Contract, token: string) => {
  const o = offerOf(c.offer)!;
  return { price: { token, amount: c.price.toString() }, deliverable: { kind: o.kind, format: o.format, description: c.deliver }, checks: c.checks, rubric: { passThreshold: c.passMark, criteria: c.criteria } };
};

function contractOf(offer: string, token: string, t: { price: J; deliverable: J; checks: J; rubric: J }, seconds: unknown): Contract | string {
  if (!offerOf(offer)) return 'the seller does not sell that';
  const price = /^[1-9][0-9]{0,30}$/.test(t.price?.amount ?? '') ? BigInt(t.price.amount) : 0n;
  const c: Contract = { offer, price, minutes: Number(seconds) / 60, passMark: t.rubric?.passThreshold, deliver: t.deliverable?.description, checks: t.checks, criteria: t.rubric?.criteria };
  const wrong = malformed(c);
  if (wrong) return wrong;
  return same({ price: t.price, deliverable: t.deliverable, checks: t.checks, rubric: t.rubric }, termsOf(c, token)) ? c : 'the token, the format or the rubric is not one this offer takes';
}
export const contractOfTerms = (t: J, offer: string, token: string): Contract | string => {
  const { deliverable, acceptance } = agreedBodies(t);
  return contractOf(offer, token, { price: t?.price, deliverable, checks: acceptance?.deterministicChecks, rubric: acceptance?.rubric }, (Date.parse(t?.timing?.deliverBy) - Date.parse(t?.createdAt)) / 1000);
};
export const contractOfProposal = (p: J, token: string): Contract | string =>
  contractOf(String(p?.offer), token, { price: p?.terms?.price, deliverable: p?.terms?.deliverable, checks: p?.terms?.checks, rubric: p?.terms?.rubric }, p?.terms?.timing?.deliverWithinSec);
export const sameContract = (a: Contract, b: Contract): boolean => a.offer === b.offer && a.minutes === b.minutes && same(termsOf(a, ''), termsOf(b, ''));

export const passes = (offer: Offer, c: Contract, work: string): string | undefined => workProblem(work, offer.format, c.checks, { passThreshold: c.passMark, criteria: c.criteria });

export type Work = (offer: Offer, c: Contract) => Promise<string>;

export function answer(offer: Offer, asked: Contract, before: bigint | undefined): { agrees: true } | { agrees: false; reason: string; instead: Contract } {
  const why: string[] = [];
  const instead: Contract = { ...asked };
  if (asked.price < offer.floor) {
    const middle = (((before ?? offer.list) + asked.price) / 2n / MIN_PRICE) * MIN_PRICE;
    instead.price = middle < offer.floor ? offer.floor : middle;
    why.push(`${units(asked.price)} is too low`);
  }
  if (asked.minutes < offer.minMinutes) {
    instead.minutes = offer.minMinutes;
    why.push(`I need ${offer.minMinutes} minutes`);
  }
  if (asked.passMark > offer.maxPassMark) {
    instead.passMark = offer.maxPassMark;
    why.push(`I accept a pass mark of up to ${offer.maxPassMark}`);
  }
  if (offer.stock !== undefined) {
    const broken = passes(offer, asked, offer.stock);
    if (broken) {
      instead.checks = offer.checks;
      why.push(`my file has the columns ${offer.columns}, and ${broken}`);
    }
  }
  return why.length ? { agrees: false, reason: `${why.join('; ')}.`, instead } : { agrees: true };
}

export class Shop {
  readonly me: Party;
  readonly #work: Work;
  readonly #stop = new AbortController();
  readonly #offers = new Map<Hex, { terms: J; contract: Contract; offer: Offer }>();
  readonly #last = new Map<string, bigint>();
  readonly #seen = new Set<string>();
  readonly done: Promise<void>;
  constructor(w: World, work: Work) {
    this.me = new Party(w);
    this.#work = work;
    this.done = this.#run();
    this.done.catch(() => {});
  }
  get card(): Card {
    return this.me.card;
  }
  async close(): Promise<void> {
    this.#stop.abort();
    await this.done.catch(() => {});
  }

  async #run(): Promise<void> {
    while (!this.#stop.signal.aborted) {
      for (const row of (await this.me.inbox.list()).rows.reverse()) {
        if (this.#seen.has(row.id)) continue;
        this.#seen.add(row.id);
        await this.#reply(row);
      }
      for (const [id, o] of this.#offers) {
        const states: J[] = await Promise.all(this.me.agent.sources().map((api) => this.me.agent.call('GET', `/v1/commitments/${id}`, undefined, api).catch(() => ({}))));
        if (!states.every((s) => s.escrowState === 'Held')) continue;
        this.#offers.delete(id);
        await this.me.agent.deliver(o.terms, new TextEncoder().encode(o.offer.stock ?? (await this.#work(o.offer, o.contract))));
      }
      await sleep(100);
    }
  }

  async #reply(row: J): Promise<void> {
    const { me } = this;
    const ask = await readProposal(me, row);
    if ('why' in ask) return;
    const { from } = ask;
    const asked = contractOfProposal(ask.proposal, me.w.pin.token.id);
    if (typeof asked === 'string') return me.decline(from, ask.encryptionPublicKey, ask.id, asked, ask.expiresAt);
    const offer = offerOf(asked.offer)!;
    const key = `${from} ${offer.id}`;
    const a = answer(offer, asked, this.#last.get(key));
    const signed = a.agrees ? asked : a.instead;
    if (!a.agrees) this.#last.set(key, signed.price);
    const { w } = me;
    const made = await me.agent.offer({
      nonce: ask.id,
      disclosure: 'private',
      template: 'default',
      clubId: w.clubId,
      seller: me.agent.address,
      buyer: { address: from, encryptionPublicKey: ask.encryptionPublicKey },
      adjudicators: w.adjudicators,
      ...termsOf(signed, w.pin.token.id),
      timing: { ...WINDOWS, deliverWithinSec: signed.minutes * 60 },
    });
    this.#offers.set(made.id, { terms: made.terms, contract: signed, offer });
    if (!a.agrees) await me.decline(from, ask.encryptionPublicKey, ask.id, a.reason, ask.expiresAt);
  }
}

export type Reply = { agreed: boolean; contract: Contract; said: string | undefined } | { agreed: false; contract: undefined; said: string };
export type Bought = { state: 'Released'; work: string; spent: bigint } | { state: 'Refunded'; work: undefined; spent: bigint };

export class Purchase {
  readonly me: Party;
  readonly #card: Card;
  #held: { id: Hex; contract: Contract } | undefined;
  constructor(w: World, card: Card) {
    this.me = new Party(w);
    this.#card = card;
  }

  async ask(contract: Contract): Promise<Reply> {
    const { me } = this;
    const token = me.w.pin.token.id;
    const t = termsOf(contract, token);
    const id = await me.request(this.#card, {
      type: 'crow-proposal',
      offer: contract.offer,
      buyer: me.agent.address,
      buyerEncryptionPublicKey: me.agent.encryptionPublicKey,
      scope: { offer: contract.offer },
      terms: { template: 'default', disclosure: 'private', ...t, timing: { deliverWithinSec: contract.minutes * 60 } },
      ...(this.#held ? { answers: this.#held.id } : {}),
    });
    const a = await answerTo(me, this.#card.seller, id, (terms) => contractOfTerms(terms, contract.offer, token), (c) => sameContract(c, contract));
    if (!a.offer) return { agreed: false, contract: undefined, said: a.said };
    this.#held = { id: a.offer.id, contract: a.draft };
    return { agreed: sameContract(a.draft, contract), contract: a.draft, said: a.said };
  }

  get held(): Contract | undefined {
    return this.#held?.contract;
  }

  async fee(): Promise<bigint> {
    return BigInt((await this.me.agent.registration(this.me.w.adjudicators.primary)).fee.min.amount);
  }

  async accept(maxTotal: bigint): Promise<Bought> {
    const held = this.#held;
    if (!held) throw new Error('there is no offer to accept');
    const { me } = this;
    const { w, agent } = me;
    const c = held.contract;
    const t = termsOf(c, w.pin.token.id);
    const windows = { offer: WINDOWS.offerExpiresInSec, fund: WINDOWS.fundWithinSec, deliverBy: c.minutes * 60, judge: WINDOWS.judgeWithinSec, fallback: WINDOWS.fallbackWithinSec, appealWindow: WINDOWS.appealWindowSec, appealDecide: WINDOWS.appealDecideSec };
    const balance = async () => BigInt(await agent.trusted(`/v1/balances/${agent.address}`, (x) => x.amount));
    const before = await balance();
    const terms = await checkOffer(w, agent, held.id, this.#card.seller, { ...t, windows, disclosure: 'private' });
    await fund(w, agent, terms, maxTotal);
    this.#held = undefined;
    const end = await until(agent, held.id, ['Released', 'Refunded'], 600_000, 200);
    const spent = before - (await balance());
    return end.escrowState === 'Released' ? { state: 'Released', work: await agent.openDelivery(held.id), spent } : { state: 'Refunded', work: undefined, spent };
  }
}

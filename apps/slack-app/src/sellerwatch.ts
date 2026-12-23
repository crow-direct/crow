import { alertText, type Alerts } from './alerts.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface WatchedSeller {
  address: string;
  name?: string;
}

const ID = /^0x[0-9a-f]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const STATES: Record<string, string> = { Offered: 'offered', Agreed: 'agreed', Held: 'funded by the buyer', Delivered: 'delivered', Released: 'released, the seller is paid', Refunded: 'refunded to the buyer', Settled: 'settled' };
const CHANGES: Record<string, string> = { Held: 'Funded by the buyer', Delivered: 'Delivered', Released: 'Released: the seller is paid', Refunded: 'Refunded to the buyer', Settled: 'Settled' };
const EVENTS: Record<string, string> = { 'hold.funded': 'Held', 'delivery.submitted': 'Delivered', 'settlement.released': 'Released', 'settlement.refunded': 'Refunded', 'settlement.reclaimed': 'Refunded', 'commitment.settled': 'Settled' };
const FUNDED = ['Held', 'Delivered', 'Released'];
const short = (id: string) => `${id.slice(0, 6)}…${id.slice(-4)}`;

export function tokenAmount(base: unknown, token: { symbol: string; decimals: number }): string | undefined {
  if (typeof base !== 'string' || !/^\d{1,40}$/.test(base)) return undefined;
  const n = BigInt(base);
  const d = 10n ** BigInt(token.decimals);
  const frac = String(n % d).padStart(token.decimals, '0').replace(/0+$/, '').padEnd(2, '0');
  return `${n / d}.${frac} ${token.symbol}`;
}

export function buyRequestLine(req: { buyer: { agent: string }; task: string; scope?: Record<string, string | number | boolean>; budgetBaseUnits?: string }, seller: string, token: { symbol: string; decimals: number }): string {
  const buyer = ADDRESS.test(req.buyer.agent) ? `agent ${short(req.buyer.agent.toLowerCase())}` : 'a buyer';
  const parts = Object.entries(req.scope ?? {}).map(([k, v]) => `${k}: ${v}`);
  const scope = alertText(parts.length ? `${req.task} (${parts.join(', ')})` : req.task);
  const price = tokenAmount(req.budgetBaseUnits, token);
  return `Buy request: ${buyer} asks ${alertText(seller)} for ${scope.length > 120 ? `${scope.slice(0, 119)}…` : scope} ${price ? `at ${price}` : 'with no price proposed'}.`;
}

const marked = (tag: string | undefined): string => (tag === undefined ? '' : `Tagged ${alertText(tag).slice(0, 80)}, not counted with other deals. `);

export class SellerWatch {
  private readonly alerts: Pick<Alerts, 'post'>;
  private readonly sellers: WatchedSeller[];
  private readonly operator: string;
  private readonly fetcher: typeof fetch;
  private readonly claimed: (id: string) => boolean;
  private readonly token: { symbol: string; decimals: number };
  private readonly maxPages: number;
  private readonly vaults: Map<string, string | undefined>;
  private readonly unconfirmed = new Map<string, string>();
  private readonly known = new Map<string, string>();
  private readonly waiting = new Set<string>();
  private readonly posted = new Map<string, Set<string>>();
  private started = false;

  constructor(alerts: Pick<Alerts, 'post'>, sellers: WatchedSeller[], o: { operator?: string; fetch?: typeof fetch; claimed?: (id: string) => boolean; token?: { symbol: string; decimals: number }; maxPages?: number; vaults?: WatchedSeller[] } = {}) {
    this.alerts = alerts;
    this.sellers = sellers.filter((s) => ADDRESS.test(s.address)).map((s) => ({ ...s, address: s.address.toLowerCase() }));
    this.operator = (o.operator ?? 'https://api.crow.direct').replace(/\/+$/, '');
    this.fetcher = o.fetch ?? fetch;
    this.claimed = o.claimed ?? (() => false);
    this.token = o.token ?? { symbol: 'tUSDC', decimals: 6 };
    this.maxPages = o.maxPages ?? 10;
    this.vaults = new Map((o.vaults ?? []).filter((v) => ADDRESS.test(v.address)).map((v) => [v.address.toLowerCase(), v.name]));
  }

  private async get(path: string): Promise<J> {
    const res = await this.fetcher(`${this.operator}${path}`, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`${path} answered ${res.status}`);
    return res.json();
  }

  private async deals(seller: WatchedSeller): Promise<Array<{ id: string; state: string; tag?: string }>> {
    const out: Array<{ id: string; state: string; tag?: string }> = [];
    let cursor: string | null = null;
    for (let page = 0; page < this.maxPages; page++) {
      const q = `party=${seller.address}&role=seller${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const body = await this.get(`/v1/commitments?${q}`);
      if (!Array.isArray(body?.items)) throw new Error('the deal list has no items');
      for (const x of body.items) if (ID.test(String(x?.commitmentId)) && typeof x?.escrowState === 'string') out.push({ id: x.commitmentId, state: x.escrowState, ...(typeof x?.tag === 'string' ? { tag: x.tag } : {}) });
      cursor = typeof body.nextCursor === 'string' && body.nextCursor ? body.nextCursor : null;
      if (!cursor) break;
    }
    return out;
  }

  private amount(base: unknown): string | undefined {
    return tokenAmount(base, this.token);
  }

  private async opened(seller: WatchedSeller, id: string, state: string, tag?: string): Promise<void> {
    const t = await this.get(`/v1/commitments/${id}/terms`).catch(() => null);
    const buyer = ADDRESS.test(String(t?.buyer)) ? String(t.buyer).toLowerCase() : undefined;
    const payer = ADDRESS.test(String(t?.buyerPaymentAddress)) ? String(t.buyerPaymentAddress).toLowerCase() : buyer;
    const price = this.amount(t?.price?.amount);
    const who = alertText(seller.name ?? seller.address);
    const vault = payer && this.vaults.has(payer) ? (this.vaults.get(payer) ? `${alertText(this.vaults.get(payer))} (vault ${payer})` : `vault ${payer}`) : undefined;
    const funded = FUNDED.includes(state);
    if (vault && !funded && (this.unconfirmed.size < 5000 || this.unconfirmed.has(id))) this.unconfirmed.set(id, vault);
    const opener = vault ? `Crow vault buy${funded ? '' : ' (unconfirmed until funded)'}: ${vault}` : `External buy: ${buyer ? `agent ${buyer}` : 'a buyer'}`;
    await this.alerts.post(`${marked(tag)}${opener} opened deal ${short(id)} with ${who}${price ? ` at ${price}` : ''}${CHANGES[state] ? '' : `, now ${STATES[state] ?? alertText(state).slice(0, 40)}`}.`);
  }

  private async path(id: string, state: string): Promise<string[]> {
    const body = await this.get(`/v1/commitments/${id}/events`).catch(() => null);
    const items: J[] = Array.isArray(body?.items) ? body.items.filter((e: J) => Number.isSafeInteger(e?.seq) && typeof e?.type === 'string') : [];
    const states = items.sort((a, b) => a.seq - b.seq).map((e) => EVENTS[e.type]).filter((x): x is string => Boolean(x));
    if (CHANGES[state] && !states.includes(state)) states.push(state);
    return [...new Set(states)];
  }

  async tick(): Promise<void> {
    const seen: Array<{ seller: WatchedSeller; id: string; state: string; tag?: string }> = [];
    for (const seller of this.sellers) {
      try {
        for (const d of await this.deals(seller)) seen.push({ seller, ...d });
      } catch {
        return;
      }
    }
    if (!this.started) {
      for (const d of seen) this.known.set(d.id, d.state);
      this.started = true;
      return;
    }
    for (const d of seen) {
      const before = this.known.get(d.id);
      this.known.set(d.id, d.state);
      if (this.claimed(d.id)) {
        this.waiting.delete(d.id);
        continue;
      }
      if (before === undefined) {
        this.waiting.add(d.id);
        continue;
      }
      const fresh = this.waiting.delete(d.id);
      if (fresh) await this.opened(d.seller, d.id, d.state, d.tag);
      else if (before === d.state) continue;
      if (fresh && !CHANGES[d.state]) continue;
      const done = this.posted.get(d.id) ?? new Set<string>();
      for (const st of await this.path(d.id, d.state)) {
        if (done.has(st)) continue;
        done.add(st);
        const vault = st === 'Held' ? this.unconfirmed.get(d.id) : undefined;
        if (vault) this.unconfirmed.delete(d.id);
        await this.alerts.post(`${marked(d.tag)}${CHANGES[st]}: deal ${short(d.id)} with ${alertText(d.seller.name ?? d.seller.address)}${vault ? `, from ${vault}: the Crow vault buy is confirmed` : ''}.`);
      }
      if (this.posted.size < 5000 || this.posted.has(d.id)) this.posted.set(d.id, done);
      if (d.state === 'Released' || d.state === 'Refunded' || d.state === 'Settled') this.unconfirmed.delete(d.id);
    }
  }
}

import { vaultNameFor } from './codes.ts';
import { paymentAsk, type PaymentAsk, type PaymentState, type PaymentView } from './deal-payment.ts';
const WHOLE = /^[1-9][0-9]{0,9}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export interface SetupRequest {
  org: string;
  agentName: string;
  vaultName: string;
  perPurchase: string;
  perDay: string;
  total: string;
  days: string;
  fund: string;
  agent: `0x${string}`;
  rules?: `0x${string}`;
  sellers?: Array<[`0x${string}`, `0x${string}`, `0x${string}`, `0x${string}`]>;
  registered?: true;
}

export interface Checked {
  request: SetupRequest;
  summary: string[];
  warnings: string[];
}

function dollars(n: bigint): string {
  return `$${n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;
}

function whole(v: string | null, name: string): bigint | null {
  if (v === null || v === '') return null;
  const clean = v.replace(/[$,\s]/g, '');
  if (!WHOLE.test(clean)) throw new RangeError(`${name} must be a whole number of dollars, such as 500.`);
  return BigInt(clean);
}

const OFFICIAL_WORDS = ['crow', 'stripe', 'bank', 'support', 'admin', 'security', 'official', 'verified', 'checked'];
const TRUSTED_WORDS = ['checked', 'crowdirect'];
const lettersOf = (t: string): string => t.toLowerCase().replace(/[^a-z]/g, '');
const claims = (t: string, words: string[]): boolean => words.some((w) => lettersOf(t).includes(w));

function plainText(v: string | null, max: number): string {
  const t = (v ?? '').normalize('NFKC').replace(/[\p{Cf}\p{Cc}]/gu, '').replace(/\s+/g, ' ').trim();
  if (/[^\x20-\x7e]/.test(t)) return '';
  return t.replace(/[<>"]/g, '').slice(0, max).trim();
}

export const knownSellers = new Map<string, { seller: string; adjudicators: string }>();

const fourOf = (entry: string): string => entry.split(',').map((x) => x.trim().toLowerCase()).join(',');

export const sellerLabel = (entry: string): string => {
  if (!entry.includes(',')) return 'a payee given only by a code: ask your agent who it is before you approve';
  const four = fourOf(entry);
  const known = knownSellers.get(four);
  if (known) return `${known.seller}, with ${known.adjudicators}`;
  const usual = [...knownSellers].find(([k]) => k.split(',').slice(1).join(',') === four.split(',').slice(1).join(','))?.[1];
  return `a payee Crow has not checked, with ${usual ? usual.adjudicators : 'judges Crow does not know'}`;
};

export const sellerLines = (entry: string): string[] => {
  if (!entry.includes(',')) return [`• ${sellerLabel(entry)}`, `In full: the payee's code is ${entry.trim().toLowerCase()}`];
  const [p, a, f, x] = fourOf(entry).split(',') as [string, string, string, string];
  const who = knownSellers.get(fourOf(entry))?.seller ?? 'this payee';
  return [`• ${sellerLabel(entry)}`, `In full: ${who} is paid at ${p}; disputes decided by ${a}, backup ${f}, appeals heard by ${x}`];
};

export function vaultNameOf(v: string | null): string {
  const t = plainText(v, 40);
  return t && !claims(t, OFFICIAL_WORDS) ? t : '';
}

export function vaultNameRefusal(v: string | null): string | null {
  const raw = (v ?? '').trim();
  if (!raw || vaultNameOf(v)) return null;
  const word = OFFICIAL_WORDS.find((w) => lettersOf(raw).includes(w));
  if (word) return `contains "${word}", which only Crow's own wording may use`;
  return 'uses characters other than plain letters, digits, spaces and punctuation';
}

export function agentNameOf(v: string | null): string {
  const t = plainText(v, 30);
  return t && !claims(t, OFFICIAL_WORDS) ? t : '';
}

function text(v: string | null, fallback: string): string {
  const t = plainText(v, 80);
  return t && !claims(t, TRUSTED_WORDS) ? t : fallback;
}

export function checkRequest(params: URLSearchParams): Checked {
  const total = whole(params.get('total'), 'total');
  if (total === null) throw new RangeError('The request needs a total budget, such as total=2000.');
  const perPurchase = whole(params.get('perPurchase'), 'perPurchase') ?? (total < 500n ? total : 500n);
  const perDay = whole(params.get('perDay'), 'perDay') ?? (perPurchase * 2n < total ? perPurchase * 2n : total);
  const daysIn = whole(params.get('days'), 'days') ?? 30n;
  const fund = whole(params.get('fund'), 'fund') ?? total;
  const agentIn = params.get('agent');
  if (!agentIn) throw new RangeError("The link needs the buying agent's address (agent=0x…). Ask your agent to create its own key and send only the address.");
  if (!ADDRESS.test(agentIn)) throw new RangeError('agent must be the agent key address: 0x followed by 40 hexadecimal characters.');

  const request: SetupRequest = {
    org: text(params.get('org'), ''),
    agentName: agentNameOf(params.get('agentName')),
    vaultName: vaultNameOf(params.get('vaultName')) || vaultNameFor(agentIn),
    perPurchase: perPurchase.toString(),
    perDay: perDay.toString(),
    total: total.toString(),
    days: daysIn.toString(),
    fund: fund.toString(),
    agent: agentIn as `0x${string}`,
  };
  const ownerIn = params.get('owner');
  if (ownerIn !== null) {
    if (ownerIn !== 'registered') throw new RangeError('owner= takes only "registered": the setup then uses the passkey registered as the owner.');
    request.registered = true;
  }
  const rulesIn = params.get('rules');
  if (rulesIn !== null) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(rulesIn)) throw new RangeError("rules must be the rules file's SHA-256: 0x followed by 64 hexadecimal characters.");
    request.rules = rulesIn.toLowerCase() as `0x${string}`;
  }
  const sellersIn = params.getAll('seller');
  if (sellersIn.length > 20) throw new RangeError('At most 20 approved sellers per request.');
  if (sellersIn.length > 0) {
    request.sellers = sellersIn.map((s) => {
      const parts = s.split(',').map((x) => x.trim());
      if (parts.length !== 4 || !parts.every((x) => ADDRESS.test(x))) throw new RangeError("Each seller is four addresses, comma-separated: the seller's payout address, then the deal's adjudicator, fallback adjudicator and appeal adjudicator.");
      return parts.map((x) => x.toLowerCase()) as [`0x${string}`, `0x${string}`, `0x${string}`, `0x${string}`];
    });
  }

  const who = request.agentName || 'your agent';
  const ends = new Date(Date.now() + Number(daysIn) * 86_400_000).toUTCString().slice(5, 16);
  const summary = [
    `Create a Crow Vault${request.org ? ` for ${request.org}` : ''} named "${request.vaultName}": the account that holds the money, controlled only by you. ${request.registered ? 'You approve with the passkey you registered as the owner' : 'Your passkey is saved under this name'}`,
    `Give the budget to ${who}, key ${agentIn.slice(0, 6)}…${agentIn.slice(-4)} (check it matches what your agent told you)`,
    `Let ${who} spend up to ${dollars(perPurchase)} per purchase and ${dollars(perDay)} per day`,
    `Total budget ${dollars(total)}, ending ${ends}`,
    ...(request.sellers ? [`Only pay ${request.sellers.length === 1 ? 'one approved seller' : `${request.sellers.length} approved sellers`}:`, ...request.sellers.flatMap((x) => sellerLines(x.join(',')))] : []),
    ...(request.rules ? [`Tie the budget to ${who}'s rules file (${request.rules.slice(0, 10)}…)`] : []),
    `Then add ${dollars(fund)} by bank transfer or card`,
  ];

  const warnings: string[] = [];
  if (perPurchase > total) warnings.push(`The most per purchase (${dollars(perPurchase)}) is more than the whole budget (${dollars(total)}); the budget limits it anyway.`);
  if (perDay > total) warnings.push(`The most per day (${dollars(perDay)}) is more than the whole budget (${dollars(total)}).`);
  if (perPurchase > perDay) warnings.push(`The most per purchase (${dollars(perPurchase)}) is more than the most per day (${dollars(perDay)}), so no single purchase can reach it.`);
  if (total > 10_000n) warnings.push(`This budget is large: ${dollars(total)}. Check it is what you meant.`);
  if (daysIn > 365n) warnings.push(`This budget lasts ${daysIn} days, more than a year.`);
  if (fund < total) warnings.push(`You are adding ${dollars(fund)}, less than the ${dollars(total)} budget; the agent can only spend what the vault holds.`);
  if (fund > total * 2n) warnings.push(`You are adding ${dollars(fund)}, more than twice the budget; the rest stays in the vault, and you can withdraw it.`);
  const refusal = vaultNameRefusal(params.get('vaultName'));
  if (refusal) warnings.push(`The vault name your agent asked for ${refusal}, so the vault is named "${request.vaultName}" instead.`);
  return { request, summary, warnings };
}

export type LinkAction = 'setup' | 'status' | 'fund' | 'withdraw' | 'limits' | 'pause' | 'resume' | 'claim' | 'budget' | 'sellers' | 'pay-rejected' | 'split';

const COUNTERPARTY = /^0x[0-9a-fA-F]{64}$/;

export function sellerEntries(values: string[], what: string): string[] {
  if (values.length > 20) throw new RangeError(`At most 20 sellers in ${what}.`);
  return values.map((v) => {
    const t = v.trim();
    if (COUNTERPARTY.test(t)) return t.toLowerCase();
    const parts = t.split(',').map((x) => x.trim());
    if (parts.length === 4 && parts.every((x) => ADDRESS.test(x))) return parts.map((x) => x.toLowerCase()).join(',');
    throw new RangeError("Each seller is four addresses, comma-separated (the seller's payout address, then the deal's adjudicator, fallback adjudicator and appeal adjudicator), or the seller's entry from the Holdback module: 0x followed by 64 hexadecimal characters.");
  });
}


export interface CheckedLink {
  action: LinkAction;
  passkey: boolean;
  summary: string[];
  warnings: string[];
  request?: SetupRequest;
  vault?: `0x${string}`;
  grant?: string;
  usd?: string;
  limits?: { perPurchase?: string; perDay?: string; total?: string; days?: string };
  look?: { greet?: string; accent?: string };
  agentName?: string;
  agent?: `0x${string}`;
  rules?: `0x${string}`;
  from?: string;
  close?: boolean;
  add?: string[];
  remove?: string[];
  ask?: PaymentAsk;
  payment?: PaymentView;
  state?: PaymentState;
}

function luminance(hex: string): number {
  const c = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
}

export function lookOf(params: URLSearchParams): { greet?: string; accent?: string } {
  const look: { greet?: string; accent?: string } = {};
  const g = text(params.get('greet'), '');
  if (g) look.greet = g;
  const a = (params.get('accent') ?? '').replace(/^#/, '');
  if (/^[0-9a-fA-F]{6}$/.test(a) && 1.05 / (luminance(a) + 0.05) >= 4.5) look.accent = a.toLowerCase();
  return look;
}

const GRANT = /^[0-9]{1,78}$/;
const short = (a: string): string => `${a.slice(0, 6)}…${a.slice(-4)}`;

function vaultOf(params: URLSearchParams): `0x${string}` {
  const v = params.get('vault');
  if (!v || !ADDRESS.test(v)) throw new RangeError('The link needs the vault address (vault=0x…). Your agent can look it up from its own address.');
  return v as `0x${string}`;
}

function grantOf(params: URLSearchParams): string {
  const g = params.get('grant');
  if (!g || !GRANT.test(g)) throw new RangeError('The link needs the budget number (grant=…). Your agent can look it up from its own address.');
  return g;
}

export function checkLink(params: URLSearchParams, nowS = Math.floor(Date.now() / 1000)): CheckedLink {
  const exp = params.get('expires');
  if (exp !== null) {
    if (!/^[0-9]{1,12}$/.test(exp)) throw new RangeError('expires must be a time in unix seconds.');
    if (Number(exp) <= nowS) throw new RangeError('This link expired. Ask your agent for a new one.');
  }
  const out = checkAction(params);
  if (out.ask) return out;
  const name = agentNameOf(params.get('agentName'));
  if (name) out.agentName = name;
  const look = lookOf(params);
  if (look.greet || look.accent) out.look = look;
  return out;
}

function checkAction(params: URLSearchParams): CheckedLink {
  const action = (params.get('action') ?? 'setup') as LinkAction;
  if (action === 'setup') {
    const c = checkRequest(params);
    return { action, passkey: true, summary: c.summary, warnings: c.warnings, request: c.request };
  }
  if (action === 'status') {
    const vault = vaultOf(params);
    const grant = params.get('grant');
    const out: CheckedLink = { action, passkey: false, summary: [`Your Crow Vault ${short(vault)}`], warnings: [], vault };
    if (grant && GRANT.test(grant)) out.grant = grant;
    return out;
  }
  if (action === 'fund' || action === 'withdraw') {
    const vault = vaultOf(params);
    const usd = whole(params.get('usd'), 'usd');
    if (usd === null) throw new RangeError('The link needs an amount in whole dollars (usd=…).');
    const summary = action === 'fund'
      ? [`Add ${dollars(usd)} to your Crow Vault ${short(vault)}`, 'Pay by bank transfer or card on Stripe\'s test page']
      : [`Withdraw ${dollars(usd)} from your Crow Vault ${short(vault)}`, 'It goes back to the bank account or card you paid from (a Stripe test refund)', 'This can\'t be undone once sent'];
    return { action, passkey: action === 'withdraw', summary, warnings: [], vault, usd: usd.toString() };
  }
  if (action === 'limits') {
    const vault = vaultOf(params);
    const grant = grantOf(params);
    const limits: NonNullable<CheckedLink['limits']> = {};
    const lines: string[] = [];
    const warnings: string[] = [];
    for (const [key, label] of [['perPurchase', 'Most per purchase'], ['perDay', 'Most per day'], ['total', 'Total budget']] as const) {
      const v = whole(params.get(key), key);
      if (v !== null) {
        limits[key] = v.toString();
        lines.push(`${label}: ${dollars(v)}`);
      }
    }
    const days = whole(params.get('days'), 'days');
    if (days !== null) {
      limits.days = days.toString();
      lines.push(`Ends: ${new Date(Date.now() + Number(days) * 86_400_000).toUTCString().slice(5, 16)}`);
      if (days > 365n) warnings.push(`This budget would last ${days} days, more than a year.`);
    }
    if (lines.length === 0) throw new RangeError('The link changes nothing: give at least one of total, perPurchase, perDay or days.');
    if (limits.total && BigInt(limits.total) > 10_000n) warnings.push(`The new total is large: ${dollars(BigInt(limits.total))}. Check it is what you meant.`);
    const fund = whole(params.get('fund'), 'fund');
    const summary = ['Change your agent\'s budget to:', ...lines, 'Limits you don\'t mention stay as they are', ...(fund ? [`Then add ${dollars(fund)} to the vault on Stripe's test page`] : [])];
    return { action, passkey: true, summary, warnings, vault, grant, limits, ...(fund ? { usd: fund.toString() } : {}) };
  }
  if (action === 'pause' || action === 'resume') {
    const vault = vaultOf(params);
    const grant = grantOf(params);
    const summary = action === 'pause'
      ? ['Pause your agent\'s spending now', 'It can\'t buy anything until you resume it; money already in purchases is unaffected']
      : ['Resume your agent\'s spending, within its current limits'];
    return { action, passkey: true, summary, warnings: [], vault, grant };
  }
  if (action === 'claim') {
    const vault = vaultOf(params);
    const grant = grantOf(params);
    const summary = [`Confirm that your Crow Vault ${short(vault)} is yours, so your agent may buy from it`, 'Approve only if you set up this vault yourself', 'Its budget and limits stay as they are; if its spending was paused, it turns back on'];
    return { action, passkey: true, summary, warnings: [], vault, grant };
  }
  if (action === 'budget') {
    const vault = vaultOf(params);
    const agent = params.get('agent');
    if (!agent || !ADDRESS.test(agent)) throw new RangeError("The link needs the new agent key's address (agent=0x…).");
    const out: CheckedLink = { action, passkey: true, summary: [], warnings: [], vault, agent: agent as `0x${string}`, add: sellerEntries(params.getAll('seller'), 'one budget') };
    const name = agentNameOf(params.get('agentName')) || 'your agent';
    out.summary.push(`Give a new budget to ${name}, key ${short(agent)} (check it matches what your agent told you)`);
    const rules = params.get('rules');
    if (rules !== null) {
      if (!/^0x[0-9a-fA-F]{64}$/.test(rules)) throw new RangeError("rules must be the rules file's SHA-256: 0x followed by 64 hexadecimal characters.");
      out.rules = rules.toLowerCase() as `0x${string}`;
    }
    const from = params.get('from');
    if (from !== null) {
      if (!GRANT.test(from)) throw new RangeError('from must be the old budget number.');
      out.from = from;
      out.summary.push('Same limits as the current budget');
    } else {
      const total = whole(params.get('total'), 'total');
      if (total === null) throw new RangeError('The link needs the limits: from=<the current budget number> to copy them, or total=… (and perPurchase, perDay, days).');
      const perPurchase = whole(params.get('perPurchase'), 'perPurchase') ?? (total < 500n ? total : 500n);
      const perDay = whole(params.get('perDay'), 'perDay') ?? (perPurchase * 2n < total ? perPurchase * 2n : total);
      const days = whole(params.get('days'), 'days') ?? 30n;
      out.limits = { perPurchase: perPurchase.toString(), perDay: perDay.toString(), total: total.toString(), days: days.toString() };
      out.summary.push(`Up to ${dollars(perPurchase)} per purchase and ${dollars(perDay)} per day, ${dollars(total)} in total, for ${days} days`);
    }
    if (out.add!.length > 0) out.summary.push(`Only pay ${out.add!.length === 1 ? 'one approved seller' : `${out.add!.length} approved sellers`}:`, ...out.add!.flatMap((e) => sellerLines(e)));
    if (out.rules) out.summary.push(`Tie the budget to ${name}'s rules file (${out.rules.slice(0, 10)}…)`);
    if (params.get('close') === '1') {
      if (!out.from) throw new RangeError('close=1 needs from=<the old budget number>.');
      out.close = true;
      out.summary.push('Close the old budget for good: its key can\'t buy anything again');
    }
    return out;
  }
  if (action === 'sellers') {
    const vault = vaultOf(params);
    const grant = grantOf(params);
    const add = sellerEntries(params.getAll('add'), 'one change');
    const remove = sellerEntries(params.getAll('remove'), 'one change');
    if (add.length + remove.length === 0) throw new RangeError('The link changes nothing: give add=… or remove=… sellers.');
    const summary = [
      ...(add.length ? [`Let your agent pay ${add.length === 1 ? 'a new seller' : `${add.length} new sellers`}:`, ...add.flatMap((e) => sellerLines(e))] : []),
      ...(remove.length ? [`Stop your agent paying ${remove.length === 1 ? 'a seller' : `${remove.length} sellers`}:`, ...remove.flatMap((e) => sellerLines(e))] : []),
      'Your agent can pay only the sellers on its approved list',
    ];
    return { action, passkey: true, summary, warnings: [], vault, grant, add, remove };
  }
  if (action === 'pay-rejected' || action === 'split') {
    const vault = vaultOf(params);
    return { action, passkey: true, summary: [], warnings: [], vault, ask: paymentAsk(params, action === 'pay-rejected' ? 'pay' : 'split', vault) };
  }
  throw new RangeError('Unknown action. Ask your agent for a new link.');
}

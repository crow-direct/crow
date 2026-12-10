import { Alerts } from './alerts.ts';
import type { Runner } from './runner.ts';
import { RESPONSE_URL, type SlackApi } from './slack.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface Config {
  teamId: string;
  channels: string[];
  requesters: string[];
  approvers: string[];
  folder: string;
  deliver: 'file' | 'hash';
  maxFileBytes: number;
  token?: { symbol: string; decimals: number };
  owner?: { dir: string; owners: string[] };
  botUserId: string;
  botId: string;
}

export type Slack = Pick<SlackApi, 'post' | 'update' | 'ephemeral' | 'upload' | 'respond'>;
type LinkKind = 'register' | 'approve' | 'fund';
type Link = { id: string; kind: LinkKind; url: string; until: number; body: string; channel?: string; ts?: string; responds?: Set<string>; following?: boolean; tail?: J[] };
export type LinkState = { state: 'open' | 'used' | 'cancelled' | 'expired' | 'closed'; at?: number; passkey?: string };
const LINK_CODE = /^\/a\/([a-z]+(?:-[a-z]+){4})$/;
const LINK_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const LINK_GRACE_MS = 60_000;

const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/`{3,}/g, "'''").replace(/[\r\n\u0085\u2028\u2029]+/g, ' ').replace(/[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]|[\u{E0000}-\u{E007F}]/gu, '').replace(/[\uFE00-\uFE0F\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2800\u3164\uFFA0]|[\u{E0100}-\u{E01EF}]/gu, '').replace(/(\p{M}{2})\p{M}+/gu, '$1');
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const span = (s: number) => (s < 120 ? `${s} s` : s < 7200 ? `${Math.ceil(s / 60)} min` : `${Math.ceil(s / 3600)} h`);
export function lateLine(late: unknown): string | undefined {
  const l = late as { deliverBy?: unknown; deadline?: unknown; lateSec?: unknown } | null;
  if (typeof l?.deliverBy !== 'string' || typeof l.deadline !== 'string' || !UTC.test(l.deliverBy) || !UTC.test(l.deadline)) return undefined;
  if (typeof l.lateSec !== 'number' || !Number.isSafeInteger(l.lateSec) || l.lateSec < 1) return undefined;
  const at = l.deliverBy.slice(0, 19).replace('T', ' ');
  const clock = at.slice(0, 10) === l.deadline.slice(0, 10) ? at.slice(11) : at;
  return `the seller delivers by ${clock} UTC, ${span(l.lateSec)} after your deadline; ask again with more time`;
}
export const unslack = (s: string) => s
  .replace(/<(?:https?:\/\/|mailto:)[^|>]*\|([^>]*)>/g, '$1')
  .replace(/<((?:https?:\/\/|mailto:)[^>]*)>/g, '$1')
  .replace(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g, '@$1')
  .replace(/<#[A-Z0-9]+\|([^>]*)>/g, '#$1')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
type JobRef = { channel: string; thread: string; requester: string; jobId: string; offerTs?: string; tail?: Promise<void>; task?: string; seller?: string; budget?: string; asker?: string; who?: string; text?: string; rehearsed?: boolean; carded?: boolean };
type Consent = { asker: string; who: string; requester: string; jobId: string; task: string; seller: string; most: string; text: string; expires: number };
export const CONSENT_MS = 3_600_000;
const TASK = /^[A-Za-z0-9][A-Za-z0-9_-]{0,40}$/;
const SELLER_LINES = new Set(['quote.ask', 'quote', 'quote.failed', 'proposal.sent', 'offer.received', 'approval.needed', 'held', 'job.end', 'refund.needed']);
const scopeText = (scope: unknown) => (scope && typeof scope === 'object' ? Object.entries(scope as Record<string, unknown>).filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v)).slice(0, 6).map(([k, v]) => `${k} ${String(v).slice(0, 40)}`).join(', ') : '');
const buying = (l: J) => { const s = scopeText(l.scope); return `${String(l.task ?? 'a purchase')}${s ? ` (${s})` : ''}`; };
const PLAIN: Array<[RegExp, (m: RegExpExecArray) => string]> = [
  [/^price: (\d+) base units is above the auto limit of (\d+)$/, () => 'the price is above the amount Crow buys on its own'],
  [/^vendor: the rules ask before buying from /, () => 'your rules ask before buying from this seller'],
  [/^task: the rules ask before buying /, () => 'your rules ask before buying this'],
  [/^owner: this run asks before every funding$/, () => 'this run asks before every payment'],
  [/^classifier: the classifier did not label the job routine$/, () => 'the classifier did not call this a routine purchase'],
  [/^classifier: the classifier matched /, () => 'the classifier could not match it to one approved task'],
];
export const askedWhy = (l: J): string => {
  const why: string[] = Array.isArray(l.why) ? l.why.map((w: unknown) => String(w)) : [];
  const out: string[] = [];
  if (typeof l.gate === 'string' && l.gate) {
    const s = scopeText(l.scope);
    out.push(`${l.gate.replace(/^the request\b/i, 'Your message')}${s ? `; the agent chose ${s}` : ''}`);
  }
  for (const w of why) {
    if (out.length && /^classifier: /.test(w)) continue;
    const hit = PLAIN.find(([re]) => re.test(w));
    out.push(hit ? hit[1](hit[0].exec(w)!) : w);
  }
  const text = out.join('; ');
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : 'Your rules ask for an approval';
};
const JOB = /^slack-[A-Z0-9]+-\d+\.\d+$/;
const REQUEST = /^r-[0-9a-f]{24}$/;
const CAUSE_TEXT = /^its (?:API|adapter) [a-zA-Z0-9 ;.,'-]{1,120}$/;
const FINDING = /^(request|grant|seller|task|rules|scope|quote): /;
const STRUCTURED = /^\s*buy\s*(?:\n|$)/i;
const kv = (rows: Array<[string, unknown]>) => '```\n' + rows.filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => `${k}: ${esc(v)}`).join('\n') + '\n```';
export const amountText = (base: unknown, token: { symbol: string; decimals: number } = { symbol: 'tUSDC', decimals: 6 }) => {
  if (typeof base !== 'string' || !/^\d+$/.test(base)) return undefined;
  const n = BigInt(base);
  const d = 10n ** BigInt(token.decimals);
  const frac = token.decimals ? String(n % d).padStart(token.decimals, '0').replace(/0+$/, '').padEnd(Math.min(2, token.decimals), '0') : '';
  return `${n / d}${frac ? `.${frac}` : ''} ${token.symbol}`;
};
const grouped = (n: bigint) => n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
export const usdText = (base: string, decimals: number, up = false): string => {
  const n = BigInt(base);
  const cent = decimals >= 2 ? 10n ** BigInt(decimals - 2) : 1n;
  const cents = decimals >= 2 ? (up ? (n + cent - 1n) / cent : n / cent) : n * 10n ** BigInt(2 - decimals);
  return `$${grouped(cents / 100n)}.${String(cents % 100n).padStart(2, '0')}`;
};
export const FUNDS_POLL_S = 30;
export const FUNDS_LAPSED = 'the offer expired before funds arrived; ask again';
export const FUNDS_RESTARTED = 'the runner restarted while waiting for funds; ask again';
const JOB_THREAD = /^slack-([CG][A-Z0-9]{1,20})-(\d{10}\.\d{6})$/;
const BASE = /^\d{1,40}$/;
const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16);
export const jobIdFor = (channel: string, ts: string) => `slack-${channel}-${ts}`.replace(/[^A-Za-z0-9._:-]/g, '');
const mention = (id: string) => (!id ? '' : id.startsWith('bot:') ? 'the requesting agent' : `<@${id}>`);
const line = (...parts: string[]) => parts.filter(Boolean).join(' ');
const defang = (t: string) => t.replace(/\b([a-z][a-z0-9+.-]{1,15}):\/\//gi, '$1[:]//').replace(/\bwww\./gi, 'www[.]');
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
export const workName = (task: string, bytes: Buffer) => {
  const base = task.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'work';
  const head = bytes.subarray(0, 512).toString('utf8').trimStart();
  const ext = head.startsWith('{') || head.startsWith('[') ? 'json' : /^[^\n]*,[^\n]*\n/.test(head) ? 'csv' : bytes.subarray(0, 512).every((b) => b === 9 || b === 10 || b === 13 || (b >= 32 && b < 127)) ? 'txt' : 'bin';
  return `${base}.${ext}`;
};
const OWNER_COMMAND = /^(show limits|set limits|add seller|pause spending|resume spending|set up vault|cancel vault setup|register owner)\b/i;
const REGISTER_URL = /^(https:\/\/[a-z0-9.-]+|http:\/\/(localhost|127\.0\.0\.1))(:\d+)?\/r\?action=register&t=[A-Za-z0-9_-]{43}$/;
const SETUP_VAULT = /^set up vault per-payment ([1-9][0-9]{0,9}) per-day ([1-9][0-9]{0,9}) lifetime ([1-9][0-9]{0,9})(?: fund ([1-9][0-9]{0,9}))?(?: days ([1-9][0-9]{0,4}))?[.!]?$/i;
const noAddress = (t: string) => t.replace(/0x[0-9a-fA-F]{4,}…?[0-9a-fA-F]*/g, '[hidden]');
const SETUP_FOLDER = /^\/[A-Za-z0-9._/-]{1,200}\/agent-[0-9a-f]{8}$/;
const TRAILING_REF = /\s+Ref [A-Za-z0-9][A-Za-z0-9._:-]{0,63}\.?$/;
const APPROVAL_URL = /^(https:\/\/[a-z0-9.-]+|http:\/\/(localhost|127\.0\.0\.1))(:\d+)?\/(r\?|a\/)[A-Za-z0-9._~%&=?/-]{1,1500}$/;
const OWNER_HELP = 'Owner commands: "@Crow show limits", "@Crow set limits per-payment 250 per-day 250 lifetime 1000", "@Crow add seller <name or address>", "@Crow pause spending", "@Crow resume spending", "@Crow set up vault per-payment 250 per-day 500 lifetime 2000 fund 2000 days 30" (whole dollars; fund and days are optional), "@Crow cancel vault setup" (owners only), "@Crow register owner". Nothing changed.';
const automated = (e: J) => Boolean(e.bot_id || e.app_id || e.subtype === 'bot_message');

export class CrowSlackApp {
  private readonly seen = new Set<string>();
  private readonly deciding = new Set<string>();
  private readonly threads = new Map<string, string[]>();
  private readonly offers = new Map<string, { channel: string; ts: string }>();
  private readonly jobs = new Map<string, JobRef>();
  private readonly consents = new Map<string, Consent>();
  private readonly vaultsAdopted = new Set<string>();
  private readonly api: Slack;
  private readonly runner: Runner;
  private readonly c: Config;
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  private readonly ownerRunner?: Runner;
  private readonly pollMs: number;

  private readonly alerts?: Alerts;
  private readonly fetchLink?: typeof fetch;
  private readonly links = new Map<string, Link>();
  readonly bought = new Set<string>();

  constructor(api: Slack, runner: Runner, c: Config, o: { now?: () => number; log?: (line: string) => void; ownerRunner?: Runner; pollMs?: number; alerts?: Alerts; fetch?: typeof fetch } = {}) {
    this.api = api;
    this.runner = runner;
    if (o.ownerRunner) this.ownerRunner = o.ownerRunner;
    if (o.fetch) this.fetchLink = o.fetch;
    this.pollMs = o.pollMs ?? 5000;
    if (o.alerts) this.alerts = o.alerts;
    this.c = c;
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (() => {});
  }

  async handle(env: J): Promise<void> {
    const id = String(env?.payload?.event_id ?? env?.envelope_id ?? '');
    if (id && this.seen.has(id)) return;
    if (id) {
      this.seen.add(id);
      if (this.seen.size > 10_000) this.seen.delete(this.seen.values().next().value!);
    }
    if (env?.type === 'events_api' && env.payload?.event?.type === 'app_mention') return this.onMention(env.payload.event, String(env.payload.team_id ?? ''));
    if (env?.type === 'interactive' && env.payload?.type === 'block_actions') return this.onAction(env.payload);
  }

  private who(e: J): string | null {
    if (typeof e.user === 'string' && e.user) return e.user;
    if (typeof e.bot_id === 'string' && e.bot_id) return `bot:${e.bot_id}`;
    return null;
  }

  private async onMention(e: J, teamId: string): Promise<void> {
    if (teamId !== this.c.teamId) return;
    if (e.user === this.c.botUserId || (this.c.botId && e.bot_id === this.c.botId)) return;
    if (!this.c.channels.includes(e.channel)) return;
    if (e.user_team && e.user_team !== this.c.teamId) return;
    const who = this.who(e);
    if (!who) return;
    const raw = String(e.text ?? '').replace(new RegExp(`<@${this.c.botUserId}(?:\\|[^>]*)?>`, 'g'), '').trim();
    const text = unslack(raw);
    const asked = text.replace(TRAILING_REF, '');
    if (/^tasks[.!?]?$/i.test(asked)) return this.onTasks(e, who, teamId);
    if (OWNER_COMMAND.test(asked)) return this.onOwnerCommand(e, who, teamId, asked);
    const command = /^(status|approve|decline)[.!?]?$/i.exec(text)?.[1]?.toLowerCase();
    if (e.thread_ts && command) return this.onThreadCommand(command, e, who, teamId);
    if (e.thread_ts && /^(status|approve|decline)\b/i.test(text)) {
      if (!automated(e)) await this.api.ephemeral({ channel: e.channel, user: who, thread_ts: e.thread_ts, text: 'Reply with exactly "@Crow approve" or "@Crow decline", or use the buttons on the offer. Nothing was approved.' });
      return;
    }
    if (e.thread_ts && /^yes\b/i.test(text) && (this.consents.has(`${e.channel}:${e.thread_ts}`) || /^yes[.!]?$/i.test(text))) return this.onYes(e, who, teamId, text);
    if (!this.listed(e, who)) {
      if (!automated(e) && !who.startsWith('bot:')) await this.api.ephemeral({ channel: e.channel, user: who, thread_ts: e.ts, text: 'Only listed requesters can start a purchase. Nothing was asked or paid.' });
      return;
    }
    await this.startJob(e, who, teamId, text, []);
  }

  private listed(e: J, who: string): boolean {
    return automated(e) ? typeof e.bot_id === 'string' && this.c.requesters.includes(e.bot_id) : this.c.requesters.includes(who);
  }

  private asker(e: J, who: string): string {
    if (!automated(e)) return who;
    return typeof e.bot_id === 'string' && e.bot_id ? `bot:${e.bot_id}` : '';
  }

  private async startJob(e: J, who: string, teamId: string, text: string, extra: string[]): Promise<void> {
    const thread = String(e.thread_ts ?? e.ts);
    const jobId = jobIdFor(e.channel, String(e.ts));
    const key = `${e.channel}:${thread}`;
    this.consents.delete(key);
    this.threads.set(key, [...(this.threads.get(key) ?? []).filter((j) => j !== jobId), jobId]);
    const job: JobRef = { channel: String(e.channel), thread, requester: who, jobId, asker: this.asker(e, who), who, text };
    this.jobs.delete(jobId);
    this.jobs.set(jobId, job);
    if (this.jobs.size > 500) this.jobs.delete(this.jobs.keys().next().value!);
    if (STRUCTURED.test(text)) {
      job.rehearsed = true;
      const r = await this.runner(['rehearse', this.c.folder, '--job-id', `${jobId}.r`, '--requester', `slack:${teamId}:${who}`, '--reuse-today', '-'], { stdin: text });
      const rehearsal = r.lines.find((l) => l?.kind === 'rehearsal');
      if (rehearsal?.pass !== true) return this.rehearsalFailed(job, rehearsal, r);
    }
    await this.runner(['run', this.c.folder, '--job-id', jobId, '--requester', `slack:${teamId}:${who}`, ...extra, '-'], { stdin: text, onLine: (l) => this.enqueue(job, l) });
  }

  private async rehearsalFailed(job: JobRef, l: J, r: { stderr: string }): Promise<void> {
    const findings: string[] = Array.isArray(l?.findings) ? l.findings.filter((f: unknown) => typeof f === 'string' && FINDING.test(f)).slice(0, 6).map((f: string) => Array.from(f).slice(0, 200).join('')) : [];
    const cause = typeof l?.sellerCauseText === 'string' && CAUSE_TEXT.test(l.sellerCauseText) ? l.sellerCauseText : undefined;
    const said = typeof l?.sellerSaid === 'string' && l.sellerSaid.trim() ? ` The seller said, quoted as written: \`${esc(Array.from(l.sellerSaid).slice(0, 200).join('')).replace(/`/g, "'")}\`` : '';
    const owners = l?.owners === true && this.c.owner ? this.c.owner.owners.map((o) => `<@${o}>`).join(' ') : '';
    const why = cause ? `the seller could not price it: ${cause}` : findings.length ? findings.map((f) => esc(f)).join('; ') : `the rehearsal did not finish: ${esc(r.stderr.trim().split('\n').at(-1) ?? 'no answer').slice(0, 200)}`;
    await this.api.post({ channel: job.channel, thread_ts: job.thread, ...this.text(line(mention(job.requester), owners, `Not bought: the rehearsal before the approval found a problem, so no approver was asked and nothing was paid. ${why}.${said}`), [['job', job.jobId], ['state', 'refused'], ['rehearsal', 'failed']]) });
  }

  private async onTasks(e: J, who: string, teamId: string): Promise<void> {
    const thread = String(e.thread_ts ?? e.ts);
    const owner = this.c.owner?.owners.includes(who) === true && !automated(e) && teamId === this.c.teamId;
    if (!this.listed(e, who) && !owner) {
      if (!automated(e) && !who.startsWith('bot:')) await this.api.ephemeral({ channel: e.channel, user: who, thread_ts: thread, text: 'Only listed requesters and owners can see the approved tasks.' });
      return;
    }
    const r = await this.runner(['tasks', this.c.folder]);
    const rows = r.lines.filter((t) => t && TASK.test(String(t.task))).slice(0, 20).map((t) => {
      const fields = t.fields && typeof t.fields === 'object' ? Object.entries(t.fields as Record<string, J>).slice(0, 8).map(([k, f]) => `${k} (${Array.isArray(f?.values) ? `one of: ${f.values.slice(0, 10).join(', ')}` : f?.type === 'integer' ? `a whole number${Number.isSafeInteger(f.min) && Number.isSafeInteger(f.max) ? ` from ${f.min} to ${f.max}` : ''}` : String(f?.type ?? 'text')})`).join('; ') : '';
      return `task: ${esc(t.task)}\nseller: ${esc(t.seller)}\nfields: ${esc(fields || 'none')}\nmost: ${esc(this.amount(t.mostBaseUnits) ?? 'unread')}`;
    });
    const asker = !automated(e) ? `<@${who}>` : typeof e.user === 'string' && /^[UW][A-Z0-9]{2,20}$/.test(e.user) ? `<@${e.user}>` : '';
    await this.api.post({ channel: e.channel, thread_ts: thread, text: rows.length ? `${line(asker, 'Approved tasks. Ask with "@Crow buy", then one line each: task, every field, and optionally budget and purpose.')}\n${rows.map((x) => '```\n' + x + '\n```').join('\n')}` : line(asker, 'No approved tasks could be read.') });
  }

  private async onYes(e: J, who: string, teamId: string, text: string): Promise<void> {
    const key = `${e.channel}:${e.thread_ts}`;
    const c = this.consents.get(key);
    const human = !automated(e) && !who.startsWith('bot:');
    if (!this.listed(e, who)) {
      if (human) await this.api.ephemeral({ channel: e.channel, user: who, thread_ts: e.thread_ts, text: 'Only listed requesters can start a purchase. Nothing was asked or paid.' });
      return;
    }
    if (c && c.expires < this.now()) this.consents.delete(key);
    if (!c || c.expires < this.now()) {
      if (human) await this.api.ephemeral({ channel: e.channel, user: who, thread_ts: e.thread_ts, text: 'Nothing in this thread is waiting for a yes. Nothing was bought.' });
      return;
    }
    const asker = this.asker(e, who);
    if (!asker || asker !== c.asker || who !== c.who) {
      if (human) await this.api.ephemeral({ channel: e.channel, user: who, thread_ts: e.thread_ts, text: 'Only the requester who asked can answer this question. Nothing was bought.' });
      return;
    }
    if (!/^yes[.!]?$/i.test(text)) {
      await this.api.post({ channel: e.channel, thread_ts: e.thread_ts, ...this.text(line(mention(c.requester), `Not a yes, so nothing was bought. To buy ${esc(c.task)} from ${esc(c.seller)}, at most ${this.amount(c.most)}, reply with exactly "@Crow yes".`), [['job', c.jobId], ['state', 'needs_consent']]) });
      return;
    }
    this.consents.delete(key);
    await this.startJob(e, who, teamId, c.text, ['--seller-consent', c.task]);
  }

  private async askConsent(job: JobRef, s: J): Promise<void> {
    const task = String(s?.task ?? '');
    const seller = String(s?.vendorName || s?.vendor || '').slice(0, 80);
    const most = typeof s?.mostBaseUnits === 'string' && /^\d{1,40}$/.test(s.mostBaseUnits) ? s.mostBaseUnits : '';
    if (!TASK.test(task) || !seller || !most || !job.asker || !job.who || job.text === undefined) {
      await this.api.post({ channel: job.channel, thread_ts: job.thread, ...this.text(line(mention(job.requester), 'Not bought: the request names a seller the rules do not buy this from.'), [['job', job.jobId], ['state', 'refused']]) });
      return;
    }
    const expires = this.now() + CONSENT_MS;
    const key = `${job.channel}:${job.thread}`;
    this.consents.delete(key);
    this.consents.set(key, { asker: job.asker, who: job.who, requester: job.requester, jobId: job.jobId, task, seller, most, text: job.text, expires });
    if (this.consents.size > 500) this.consents.delete(this.consents.keys().next().value!);
    await this.api.post({ channel: job.channel, thread_ts: job.thread, ...this.text(line(mention(job.requester), `I buy ${esc(task)} only from ${esc(seller)}, at most ${this.amount(most)}. Reply "@Crow yes" in this thread to buy from them. Nothing is bought until then.`), [['job', job.jobId], ['state', 'needs_consent'], ['buying', task], ['seller', seller], ['at most', this.amount(most)], ['open until', new Date(expires).toISOString().slice(0, 19) + 'Z']]) });
  }

  private async onThreadCommand(command: string, e: J, who: string, teamId: string): Promise<void> {
    const known = this.threads.get(`${e.channel}:${e.thread_ts}`) ?? [];
    if (command === 'status') {
      const jobId = known.at(-1) ?? jobIdFor(e.channel, e.thread_ts);
      const r = await this.runner(['show', this.c.folder, jobId, 'status']);
      const s = r.lines[0] ?? {};
      await this.api.post({ channel: e.channel, thread_ts: e.thread_ts, ...this.text(line(mention(who), 'Status.'), [['job', jobId], ['state', s.state ?? 'unknown'], ['amount', this.amount(s.amount)], ['deliver by', s.deliverBy], ['open until', s.openUntil]]) });
      return;
    }
    if (automated(e) || who.startsWith('bot:') || !this.approverOk(who, teamId)) {
      if (!automated(e) && !who.startsWith('bot:')) await this.api.ephemeral({ channel: e.channel, user: who, thread_ts: e.thread_ts, text: 'Only approvers can approve this purchase.' });
      return;
    }
    const open: Array<{ jobId: string; requestId: string }> = [];
    for (const jobId of known) {
      const s = await this.openRequest(jobId);
      if (s) open.push({ jobId, requestId: s });
    }
    if (open.length !== 1) {
      await this.api.ephemeral({ channel: e.channel, user: who, thread_ts: e.thread_ts, text: open.length === 0 && known.length > 0 ? 'No purchase in this thread is waiting for an approval.' : 'Use the Approve or Decline button on the offer you mean. Nothing was approved.' });
      return;
    }
    await this.decide(open[0]!.requestId, command === 'approve' ? 'fund' : 'skip', who, teamId, this.jobFor({ channel: e.channel, thread: e.thread_ts, requester: '', jobId: open[0]!.jobId }));
  }

  private async openRequest(jobId: string): Promise<string | null> {
    const s = (await this.runner(['show', this.c.folder, jobId, 'status'])).lines[0] ?? {};
    return s.state === 'needs_approval' && typeof s.requestId === 'string' && REQUEST.test(s.requestId) ? s.requestId : null;
  }

  private async openRefund(jobId: string): Promise<string | null> {
    const s = (await this.runner(['show', this.c.folder, jobId, 'status'])).lines[0] ?? {};
    return typeof s.refundRequestId === 'string' && REQUEST.test(s.refundRequestId) ? s.refundRequestId : null;
  }

  private amount(base: unknown): string | undefined {
    return amountText(base, this.c.token);
  }

  private exact(base: unknown): string | undefined {
    const a = this.amount(base);
    return a?.replace(/^\d+/, (w) => grouped(BigInt(w)));
  }

  private ownerOk(e: J, who: string, teamId: string): boolean {
    return Boolean(this.c.owner && this.ownerRunner) && !automated(e) && teamId === this.c.teamId && this.c.owner!.owners.includes(who);
  }

  private askerOk(e: J, who: string, teamId: string): boolean {
    if (!automated(e)) return this.ownerOk(e, who, teamId);
    return Boolean(this.c.owner && this.ownerRunner) && teamId === this.c.teamId && typeof e.bot_id === 'string' && /^B[A-Z0-9]{2,20}$/.test(e.bot_id) && this.c.requesters.includes(e.bot_id);
  }

  private async onOwnerCommand(e: J, who: string, teamId: string, text: string): Promise<void> {
    const thread = String(e.thread_ts ?? e.ts);
    if (!this.askerOk(e, who, teamId)) {
      if (!automated(e) && !who.startsWith('bot:')) await this.api.ephemeral({ channel: e.channel, user: who, thread_ts: thread, text: /^register owner\b/i.test(text) ? 'Only Crow\'s listed owners, or the agents they list, can ask for the owner register link. Nothing changed.' : 'Only the vault\'s listed owners can see or change its limits and sellers. Nothing changed.' });
      return;
    }
    const dir = this.c.owner!.dir;
    const run = this.ownerRunner!;
    const asker = automated(e) && typeof e.user === 'string' && /^[UW][A-Z0-9]{2,20}$/.test(e.user) && !this.c.owner!.owners.includes(e.user) ? `<@${e.user}>` : '';
    if (/^show limits[.!?]?$/i.test(text)) {
      const r = await run(['show', dir]);
      const s = r.lines[0];
      if (r.code !== 0 || !s) { await this.api.post({ channel: e.channel, thread_ts: thread, text: line(asker, `Could not read the limits: ${esc(r.stderr.trim().split('\n').at(-1) ?? 'no answer')}`) }); return; }
      const sym = this.c.token?.symbol ?? 'tUSDC';
      await this.api.post({ channel: e.channel, thread_ts: thread, ...this.text(line(asker, 'Vault limits.'), [['vault', s.vault], ['agent', s.agent], ['per payment', s.caps ? `${s.caps.perPayment} ${sym}` : 'no grant'], ['per period', s.caps ? `${s.caps.perPeriod} ${sym} per ${s.caps.periodSec} s` : ''], ['lifetime', s.caps ? `${s.caps.lifetime} ${sym}` : ''], ['owner', s.owner === 'passkey' ? 'a passkey, through approve.crow.direct' : s.owner === 'key' ? 'a key on the signing machine' : ''], ['open deals', s.openDeals], ['sellers', (s.sellers ?? []).map((v: J) => `${v.name ?? v.id} ${v.seller}`).join('; ')]]) });
      return;
    }
    if (/^set up vault\b/i.test(text)) return this.onSetupVault(e, who, thread, text, asker);
    if (/^cancel vault setup\b/i.test(text)) return this.onCancelSetup(e, who, thread, text);
    if (/^register owner[.!]?$/i.test(text)) return this.onRegisterOwner(e, thread, asker);
    const limits = /^set limits per-payment (\S+) per-day (\S+) lifetime (\S+?)[.!]?$/i.exec(text);
    const seller = /^add seller (.{1,80}?)[.!]?$/i.exec(text);
    const pause = /^(pause|resume) spending[.!]?$/i.exec(text)?.[1]?.toLowerCase();
    const args = limits ? ['plan', dir, 'limits', limits[1]!, limits[2]!, limits[3]!] : seller ? ['plan', dir, 'seller', ...seller[1]!.trim().split(/\s+/)] : pause ? ['plan', dir, pause] : null;
    if (!args) {
      const help = OWNER_HELP;
      if (automated(e)) await this.api.post({ channel: e.channel, thread_ts: thread, text: line(asker, help) });
      else await this.api.ephemeral({ channel: e.channel, user: who, thread_ts: thread, text: help });
      return;
    }
    const r = await run(args);
    const plan = r.lines[0];
    if (r.code === 0 && plan?.approve) return this.postApproval(e.channel, thread, plan.approve, asker);
    if (r.code !== 0 || !plan || !/^0x[0-9a-f]{64}$/.test(String(plan.planHash))) {
      await this.api.post({ channel: e.channel, thread_ts: thread, text: line(asker, `No change was planned: ${esc(r.stderr.trim().split('\n').at(-1) ?? 'no answer')}`) });
      return;
    }
    const owners = line(...this.c.owner!.owners.map((o) => `<@${o}>`), asker);
    const body = `${owners} Vault change to approve. Nothing changes until an owner approves here and then confirms on the signing machine.\n\`\`\`\n${(plan.lines as string[]).map((l) => esc(l)).join('\n')}\nplan ${plan.planHash}\n\`\`\``;
    await this.api.post({ channel: e.channel, thread_ts: thread, text: body, blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: body, verbatim: true } },
      { type: 'actions', elements: [
        { type: 'button', action_id: 'crow_owner_approve', style: 'danger', text: { type: 'plain_text', text: 'Approve and sign' }, value: String(plan.planHash) },
        { type: 'button', action_id: 'crow_owner_cancel', text: { type: 'plain_text', text: 'Cancel' }, value: String(plan.planHash) },
      ] },
    ] });
  }

  private async postApproval(channel: string, thread: string, ap: J, asker = ''): Promise<void> {
    const url = String(ap.url ?? '');
    const sentence = typeof ap.sentence === 'string' && /^[a-z]+( [a-z]+){2,7}$/.test(ap.sentence) ? ap.sentence : '';
    if (!APPROVAL_URL.test(url) || typeof ap.says !== 'string' || !ap.says) {
      await this.api.post({ channel, thread_ts: thread, text: line(asker, 'No change was planned: the owner signer gave no approval link.') });
      return;
    }
    const owners = line(...this.c.owner!.owners.map((o) => `<@${o}>`), asker);
    const check = sentence ? ` The page shows the sentence "${sentence}"; approve only if it matches.` : '';
    const body = `${owners} ${esc(ap.says)} Nothing changes until an owner approves it with their passkey (Face ID or Touch ID) on the page.${check}`;
    const details = Array.isArray(ap.details) ? (ap.details as unknown[]).map(String).filter((l) => /^[\x20-\x7e]{1,400}$/.test(l)).slice(0, 20) : [];
    const detailsText = `Details, every address in full:\n${details.map((l) => esc(l)).join('\n')}`.slice(0, 2900);
    const tail = details.length ? [{ type: 'context', elements: [{ type: 'mrkdwn', text: detailsText, verbatim: true }] }] : [];
    const ts = await this.api.post({ channel, thread_ts: thread, text: `${body} <${url.replace(/&/g, '&amp;')}|Open the approval page>`, blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: body, verbatim: true } },
      { type: 'actions', elements: [{ type: 'button', action_id: 'crow_owner_open', style: 'primary', text: { type: 'plain_text', text: 'Approve with passkey' }, url }] },
      ...tail,
    ] });
    this.follow({ kind: 'approve', url, until: this.untilOf(ap.expiresAt), body, channel, ts, tail });
    const folder = String(ap.adopt?.newFolder ?? '');
    if (folder.startsWith('/')) void this.followAdoption(channel, thread, folder, asker).catch((e) => this.log(`adoption follow failed: ${(e as Error).message}`));
  }

  async followAdoption(channel: string, thread: string, folder: string, asker = '', maxPolls = 2880): Promise<void> {
    for (let i = 0; i < maxPolls; i++) {
      await new Promise((ok) => setTimeout(ok, this.pollMs * 6));
      const r = await this.ownerRunner!(['adopt', this.c.owner!.dir, folder]);
      const s = r.lines[0] ?? {};
      if (s.status === 'done') { await this.api.post({ channel, thread_ts: thread, text: line(asker, `The new budget is live. Agent ${esc(s.newAgent)} now buys under the new rules.`) }); return; }
      if (s.status === 'refused' || r.code !== 0) { await this.api.post({ channel, thread_ts: thread, text: line(asker, `The runner kept its current agent: ${esc(s.why ?? r.stderr.trim().split('\n').at(-1) ?? 'no answer')}.`) }); return; }
    }
  }

  private async onSetupVault(e: J, who: string, thread: string, text: string, asker: string): Promise<void> {
    const m = SETUP_VAULT.exec(text);
    if (!m) {
      const help = `${OWNER_HELP} The new vault takes its sellers from the staged rules file, so a setup names no seller.`;
      if (automated(e)) await this.api.post({ channel: e.channel, thread_ts: thread, text: line(asker, help) });
      else await this.api.ephemeral({ channel: e.channel, user: who, thread_ts: thread, text: help });
      return;
    }
    const r = await this.ownerRunner!(['setup', this.c.owner!.dir, m[1]!, m[2]!, m[3]!, m[4] ?? m[3]!, m[5] ?? '30', automated(e) ? 'bot' : 'owner']);
    const ap = r.lines[0]?.approve;
    const folder = String(ap?.setup?.newFolder ?? '');
    if (r.code !== 0 || !ap || ap.action !== 'setup' || !SETUP_FOLDER.test(folder)) {
      await this.api.post({ channel: e.channel, thread_ts: thread, text: line(asker, `No vault was planned: ${esc(noAddress(r.stderr.trim().split('\n').at(-1) ?? 'no answer'))}`) });
      return;
    }
    await this.postApproval(e.channel, thread, { ...ap, adopt: undefined }, asker);
    const until = Number(ap.expiresAt) > 0 ? Number(ap.expiresAt) * 1000 : this.now() + 86_400_000;
    void this.followVaultSetup(e.channel, thread, folder, asker, until).catch((x) => this.log(`vault setup follow failed: ${(x as Error).message}`));
  }

  private async onRegisterOwner(e: J, thread: string, asker: string): Promise<void> {
    const r = await this.ownerRunner!(['register', this.c.owner!.dir, automated(e) ? 'bot' : 'owner']);
    const url = String(r.lines[0]?.register?.url ?? '');
    const says = String(r.lines[0]?.register?.says ?? '');
    if (r.code !== 0 || !REGISTER_URL.test(url) || !says || /0x[0-9a-fA-F]{4}/.test(says)) {
      await this.api.post({ channel: e.channel, thread_ts: thread, text: line(asker, `No register link was made: ${esc(noAddress(r.stderr.trim().split('\n').at(-1) ?? 'no answer'))}`) });
      return;
    }
    const body = `${esc(says)} This link is only for you: it works once, so don't share it.`;
    const owners = this.c.owner!.owners;
    const link = this.remember({ kind: 'register', url, until: this.untilOf(r.lines[0]?.register?.expiresAt), body });
    const sent = await Promise.allSettled(owners.map((owner) => this.api.ephemeral({ channel: e.channel, user: owner, thread_ts: thread, text: `${body} <${url}|Open the register page>`, blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: body, verbatim: true } },
      { type: 'actions', elements: [{ type: 'button', action_id: 'crow_owner_open', style: 'primary', text: { type: 'plain_text', text: 'Register with passkey' }, url, ...(link ? { value: link.id } : {}) }] },
    ] })));
    const missed = owners.filter((_, i) => sent[i]!.status === 'rejected');
    for (const [i, o] of owners.entries()) if (sent[i]!.status === 'rejected') this.log(`register link not delivered to owner ${o}: ${String((sent[i] as PromiseRejectedResult).reason?.message ?? sent[i]).slice(0, 200)}`);
    const said = missed.length === 0 ? "I've sent the registration link to the owners privately."
      : missed.length === owners.length ? "I couldn't send the registration link to any owner privately. Check that the owners are in this channel, then ask again."
      : `I've sent the registration link privately to the owners I could reach. I couldn't reach ${missed.map((o) => `<@${o}>`).join(' ')}: check that they are in this channel.`;
    await this.api.post({ channel: e.channel, thread_ts: thread, text: line(asker, said) });
  }

  private async onCancelSetup(e: J, who: string, thread: string, text: string): Promise<void> {
    if (!this.ownerOk(e, who, String(this.c.teamId)) || !/^cancel vault setup[.!]?$/i.test(text)) {
      const msg = 'Only a listed owner can cancel a vault setup, with exactly "@Crow cancel vault setup". Nothing changed.';
      if (automated(e)) await this.api.post({ channel: e.channel, thread_ts: thread, text: msg });
      else await this.api.ephemeral({ channel: e.channel, user: who, thread_ts: thread, text: msg });
      return;
    }
    const r = await this.ownerRunner!(['cancel-setup', this.c.owner!.dir]);
    const gone = Array.isArray(r.lines[0]?.cancelled) ? (r.lines[0].cancelled as unknown[]).map(String).filter((f) => SETUP_FOLDER.test(f)) : null;
    if (r.code !== 0 || !gone) { await this.api.post({ channel: e.channel, thread_ts: thread, text: `No setup was cancelled: ${esc(noAddress(r.stderr.trim().split('\n').at(-1) ?? 'no answer'))}` }); return; }
    for (const f of gone) this.vaultsAdopted.add(f);
    await this.api.post({ channel: e.channel, thread_ts: thread, text: gone.length ? `Cancelled the waiting vault setup, by <@${who}>. Its approval link no longer leads to a vault Crow uses.` : 'No vault setup was waiting. Nothing changed.' });
  }

  private vaultLive(s: J, asker: string): string {
    const money = (x: unknown) => (/^[0-9]{1,24}(\.[0-9]{1,6})?$/.test(String(x)) ? `$${String(x).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}` : '');
    const caps = s.caps && money(s.caps.perPayment) && money(s.caps.perPeriod) && money(s.caps.lifetime) ? `, up to ${money(s.caps.perPayment)} per purchase, ${money(s.caps.perPeriod)} per day and ${money(s.caps.lifetime)} in total, in test dollars` : '';
    return line(asker, `Your new vault is live, owned by the registered owner's passkey. Crow now buys from it${caps}. "@Crow show limits" and the limit, seller and pause commands follow it after the next deploy.`);
  }

  async followVaultSetup(channel: string, thread: string, folder: string, asker = '', until = this.now() + 86_400_000, maxPolls = 2880): Promise<void> {
    for (let i = 0; i < maxPolls && this.now() < until; i++) {
      await new Promise((ok) => setTimeout(ok, this.pollMs * 6));
      if (this.vaultsAdopted.has(folder)) return;
      const r = await this.ownerRunner!(['adopt-vault', this.c.owner!.dir, folder]);
      if (this.vaultsAdopted.has(folder)) return;
      const s = r.lines[0] ?? {};
      if (r.stderr.trim()) this.log(`adopt-vault ${folder}: ${r.stderr.trim().split('\n').slice(-5).join(' | ')}`);
      if (s.status === 'done') { this.vaultsAdopted.add(folder); this.log(`vault setup ${folder}: adopted ${String(s.vault)} owned by ${String(s.principal)}`); await this.api.post({ channel, thread_ts: thread, text: this.vaultLive(s, asker) }); return; }
      if (s.status === 'refused') { await this.api.post({ channel, thread_ts: thread, text: line(asker, `Crow kept its current vault: ${esc(noAddress(String(s.why ?? 'no answer')))}`) }); return; }
    }
    if (!this.vaultsAdopted.has(folder)) await this.api.post({ channel, thread_ts: thread, text: line(asker, 'The setup link expired before a vault was approved. Crow kept its current vault.') });
  }

  private async onOwnerAction(p: J, a: J): Promise<void> {
    const user = String(p.user?.id ?? '');
    const teamId = String(p.user?.team_id ?? p.team?.id ?? '');
    const channel = String(p.channel?.id ?? p.container?.channel_id ?? '');
    const ts = String(p.message?.ts ?? '');
    const thread = String(p.message?.thread_ts ?? ts);
    const h = String(a.value ?? '');
    if (!channel || !user || !ts || !/^0x[0-9a-f]{64}$/.test(h)) return;
    if (!this.ownerOk({}, user, teamId)) {
      await this.api.ephemeral({ channel, user, thread_ts: thread, text: 'Only the vault\'s listed owners can approve a vault change. Nothing changed.' });
      return;
    }
    if (this.deciding.has(h)) return;
    this.deciding.add(h);
    try {
      if (a.action_id === 'crow_owner_cancel') {
        await this.api.update({ channel, ts, text: `Vault change ${h.slice(0, 10)}… cancelled by <@${user}> at ${hhmm(this.now())} UTC. Nothing changed.` });
        return;
      }
      const r = await this.ownerRunner!(['request', this.c.owner!.dir, h, `slack:${teamId}:${user}`]);
      if (r.code !== 0) {
        await this.api.ephemeral({ channel, user, thread_ts: thread, text: `Not approved: ${esc(r.stderr.trim().split('\n').at(-1) ?? 'the signer refused')}` });
        return;
      }
      await this.api.update({ channel, ts, text: `Vault change ${h.slice(0, 10)}… approved in Slack by <@${user}> at ${hhmm(this.now())} UTC. Waiting for the owner's confirmation on the signing machine (Touch ID, or a typed yes on a test network). Nothing changes until then.` });
      void this.followOwner(channel, ts, h).catch((e) => this.log(`owner follow failed: ${(e as Error).message}`));
    } finally {
      this.deciding.delete(h);
    }
  }

  async followOwner(channel: string, ts: string, h: string, maxPolls = 360): Promise<void> {
    for (let i = 0; i < maxPolls; i++) {
      const r = await this.ownerRunner!(['status', this.c.owner!.dir, h]);
      const s = r.lines[0] ?? {};
      if (s.status && s.status !== 'waiting') {
        const txs = Array.isArray(s.txs) ? s.txs.filter((t: J) => /^0x[0-9a-f]{64}$/.test(String(t?.tx))).map((t: J) => `${esc(t.call)} <https://sepolia.etherscan.io/tx/${t.tx}|${String(t.tx).slice(0, 10)}…>`).join(', ') : '';
        const head = s.status === 'done' ? `Vault change ${h.slice(0, 10)}… signed and sent.` : `Vault change ${h.slice(0, 10)}… not made: ${esc(s.why ?? s.status)}.`;
        await this.api.update({ channel, ts, text: `${head}${txs ? ` Transactions: ${txs}.` : ''}${s.newAgent ? ` New agent ${esc(s.newAgent)}.` : ''}` });
        return;
      }
      await new Promise((ok) => setTimeout(ok, this.pollMs));
    }
  }

  private approverOk(user: string, teamId: string): boolean {
    return teamId === this.c.teamId && this.c.approvers.includes(user);
  }

  private untilOf(expiresAtS: unknown, fallbackMs = this.now() + 86_400_000): number {
    const s = Number(expiresAtS);
    return Number.isSafeInteger(s) && s > 0 ? s * 1000 : fallbackMs;
  }

  private remember(l: Omit<Link, 'id'>): Link | null {
    if (!this.fetchLink) return null;
    const link: Link = { ...l, id: Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(12))).toString('hex') };
    this.links.set(link.id, link);
    if (this.links.size > 500) this.links.delete(this.links.keys().next().value!);
    return link;
  }

  private follow(l: Omit<Link, 'id'>): void {
    const link = this.remember(l);
    if (!link) return;
    link.following = true;
    void this.followLink(link).catch((e) => this.log(`passkey link follow failed: ${(e as Error).message}`));
  }

  private async onLinkOpened(p: J, a: J): Promise<void> {
    const link = this.links.get(String(a.value ?? ''));
    const user = String(p.user?.id ?? '');
    const respond = String(p.response_url ?? '');
    if (!link || link.kind !== 'register' || !this.ownerOk({}, user, String(p.user?.team_id ?? p.team?.id ?? '')) || !RESPONSE_URL.test(respond)) return;
    link.responds ??= new Set();
    if (link.responds.size < 50) link.responds.add(respond);
    if (link.following) return;
    link.following = true;
    void this.followLink(link).catch((e) => this.log(`passkey link follow failed: ${(e as Error).message}`));
  }

  async readLink(url: string): Promise<LinkState | null> {
    const u = new URL(url);
    const code = LINK_CODE.exec(u.pathname)?.[1];
    const token = u.pathname === '/r' && u.searchParams.get('action') === 'register' ? u.searchParams.get('t') ?? '' : '';
    const signal = AbortSignal.timeout(10_000);
    const r = code ? await this.fetchLink!(`${u.origin}/requests/${code}`, { signal })
      : LINK_TOKEN.test(token) ? await this.fetchLink!(`${u.origin}/owner/link`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }), signal })
      : null;
    if (!r?.ok) return null;
    const j = (await r.json().catch(() => null)) as J;
    const state = j?.state === 'approved' || j?.state === 'used' ? 'used' : j?.state === 'cancelled' || j?.state === 'expired' ? j.state : j?.state === 'pending' || j?.state === 'open' ? 'open' : null;
    if (!state) return null;
    const at = Number(j.approvedAt ?? j.usedAt);
    return { state, ...(Number.isSafeInteger(at) && at > 0 ? { at: at * 1000 } : {}), ...(typeof j.passkey === 'string' && j.passkey ? { passkey: j.passkey } : {}) };
  }

  private linkLine(kind: LinkKind, s: LinkState): string {
    if (s.state === 'expired') return 'This link has expired; ask again.';
    if (s.state === 'closed') return 'This link is closed.';
    if (s.state === 'cancelled') return `Cancelled on the page at ${hhmm(this.now())} UTC. Nothing changed.`;
    const name = s.passkey ? Array.from(esc(noAddress(s.passkey)).replace(/"/g, "'")).slice(0, 64).join('').trim() : '';
    return `${kind === 'register' ? 'Registered' : 'Approved'} with ${name ? `passkey "${name}"` : 'a passkey'} at ${hhmm(s.at ?? this.now())} UTC.`;
  }

  async followLink(link: Link, maxPolls = 5760): Promise<void> {
    for (let i = 0; i < maxPolls; i++) {
      await new Promise((ok) => setTimeout(ok, this.pollMs * 6));
      const s = await this.readLink(link.url).catch(() => null);
      const end: LinkState | null = s && s.state !== 'open' ? s : this.now() > link.until + LINK_GRACE_MS ? { state: s ? 'expired' : 'closed' } : null;
      if (!end) continue;
      const said = this.linkLine(link.kind, end);
      const text = `${link.body}\n${said}`;
      const blocks = [{ type: 'section', text: { type: 'mrkdwn', text: link.body, verbatim: true } }, { type: 'section', text: { type: 'mrkdwn', text: said, verbatim: true } }, ...(link.tail ?? [])];
      this.links.delete(link.id);
      if (link.responds?.size) {
        for (const url of link.responds) await this.api.respond(url, { replace_original: true, text, blocks }).catch((e) => this.log(`passkey link: could not replace a private message: ${(e as Error).message}`));
      } else if (link.channel && link.ts) await this.api.update({ channel: link.channel, ts: link.ts, text, blocks });
      return;
    }
  }

  private async onAction(p: J): Promise<void> {
    const a = p.actions?.[0];
    if (a?.action_id === 'crow_owner_open') return this.onLinkOpened(p, a);
    if (a && (a.action_id === 'crow_owner_approve' || a.action_id === 'crow_owner_cancel')) return this.onOwnerAction(p, a);
    const refund = a?.action_id === 'crow_refund_approve' || a?.action_id === 'crow_refund_decline';
    if (!a || (!refund && a.action_id !== 'crow_approve' && a.action_id !== 'crow_decline' && a.action_id !== 'crow_details')) return;
    const user = String(p.user?.id ?? '');
    const teamId = String(p.user?.team_id ?? p.team?.id ?? '');
    const channel = String(p.channel?.id ?? p.container?.channel_id ?? '');
    const thread = String(p.message?.thread_ts ?? p.container?.thread_ts ?? p.message?.ts ?? '');
    const [requestId = '', jobId = ''] = String(a.value ?? '').split('|');
    if (!channel || !user || teamId !== this.c.teamId) return;
    if (!REQUEST.test(requestId) || !JOB.test(jobId) || !jobId.startsWith(`slack-${channel}-`)) return;
    if (a.action_id === 'crow_details') {
      const r = await this.runner(['show', this.c.folder, jobId, 'details']);
      const d = r.lines[0] ?? {};
      await this.api.ephemeral({ channel, user, thread_ts: thread, text: kv([['job', jobId], ['task', d.task], ['seller', d.seller], ['price', this.amount(d.price?.amount)], ['deliver by', d.deliverBy], ['checks', d.checks], ['deal', d.commitmentId], ['payment', d.tx], ['purpose', d.purpose]]) });
      return;
    }
    if (!this.approverOk(user, teamId)) {
      await this.api.ephemeral({ channel, user, thread_ts: thread, text: refund ? 'Only approvers can approve this refund.' : 'Only approvers can approve this purchase.' });
      return;
    }
    if (refund) {
      if ((await this.openRefund(jobId)) !== requestId) {
        await this.api.ephemeral({ channel, user, thread_ts: thread, text: 'This refund is not waiting for an approval any more. Nothing was signed.' });
        return;
      }
      await this.decide(requestId, a.action_id === 'crow_refund_approve' ? 'fund' : 'skip', user, teamId, this.jobFor({ channel, thread, requester: '', jobId, offerTs: String(p.message?.ts ?? '') }));
      return;
    }
    if ((await this.openRequest(jobId)) !== requestId) {
      await this.api.ephemeral({ channel, user, thread_ts: thread, text: 'This offer is not waiting for an approval any more. Nothing was approved.' });
      return;
    }
    await this.decide(requestId, a.action_id === 'crow_approve' ? 'fund' : 'skip', user, teamId, this.jobFor({ channel, thread, requester: '', jobId, offerTs: String(p.message?.ts ?? '') }));
  }

  private jobFor(fresh: JobRef): JobRef {
    const known = this.jobs.get(fresh.jobId);
    if (!known || known.channel !== fresh.channel || known.thread !== fresh.thread) return fresh;
    if (fresh.offerTs) known.offerTs = fresh.offerTs;
    return known;
  }

  private async decide(requestId: string, answer: 'fund' | 'skip', user: string, teamId: string, job: JobRef): Promise<void> {
    if (!REQUEST.test(requestId) || this.deciding.has(requestId)) return;
    this.deciding.add(requestId);
    try {
      await this.decideOnce(requestId, answer, user, teamId, job);
    } finally {
      this.deciding.delete(requestId);
    }
  }

  private async decideOnce(requestId: string, answer: 'fund' | 'skip', user: string, teamId: string, job: JobRef): Promise<void> {
    if (job.offerTs && !this.offers.has(requestId)) this.offers.set(requestId, { channel: job.channel, ts: job.offerTs });
    const r = await this.runner(['approve', this.c.folder, requestId, answer, '--by', `slack:${teamId}:${user}`], { onLine: (l) => this.enqueue(job, l) });
    if (r.code !== 0 && !r.lines.some((l) => l.kind === 'job.end')) await this.api.ephemeral({ channel: job.channel, user, thread_ts: job.thread, text: esc(r.stderr.trim().split('\n').at(-1) ?? 'The runner refused this answer.') });
  }

  private readonly busy = new Set<Promise<void>>();

  private enqueue(job: JobRef, l: J): void {
    if (typeof l?.commitmentId === 'string' && /^0x[0-9a-f]{64}$/.test(l.commitmentId) && this.bought.size < 5000) this.bought.add(l.commitmentId);
    const next = (job.tail ?? Promise.resolve()).then(() => this.render(job, l));
    job.tail = next;
    this.busy.add(next);
    void next.finally(() => this.busy.delete(next));
  }

  async idle(): Promise<void> {
    while (this.busy.size) await Promise.all([...this.busy]);
  }

  private text(head: string, rows: Array<[string, unknown]>): { text: string } {
    return { text: `${head}\n${kv(rows)}` };
  }

  async notices(): Promise<void> {
    const r = await this.runner(['notices', this.c.folder]);
    for (const n of r.lines) {
      if (n?.kind === 'relay') {
        const t = JOB_THREAD.exec(String(n.job));
        if (!t || !this.c.channels.includes(t[1]!) || !n.line || typeof n.line !== 'object' || n.line.job !== n.job) continue;
        const requester = String(n.requester ?? '').split(':').pop() ?? '';
        const job = this.jobFor({ channel: t[1]!, thread: t[2]!, requester: /^[UW][A-Z0-9]{2,20}$/.test(requester) ? requester : '', jobId: String(n.job) });
        if (!this.jobs.has(job.jobId)) this.jobs.set(job.jobId, job);
        if (this.jobs.size > 500) this.jobs.delete(this.jobs.keys().next().value!);
        await this.render(job, n.line);
        continue;
      }
      const m = n?.kind === 'notice' ? JOB_THREAD.exec(String(n.job)) : null;
      if (!m || !this.c.channels.includes(m[1]!) || n.state !== 'not_bought') continue;
      const requester = String(n.requester ?? '').split(':').pop() ?? '';
      const job: JobRef = { channel: m[1]!, thread: m[2]!, requester: /^[UW][A-Z0-9]{2,20}$/.test(requester) ? requester : '', jobId: String(n.job) };
      await this.render(job, { kind: 'job.end', state: 'not_bought', outcome: n.restarted === true ? FUNDS_RESTARTED : FUNDS_LAPSED, fundsLapsed: true, ...(n.restarted === true ? { restarted: true } : {}) });
    }
  }

  private async fundsNeeded(job: JobRef, l: J): Promise<void> {
    const d = this.c.token?.decimals ?? 6;
    if (![l.totalBaseUnits, l.balanceBaseUnits, l.shortfallBaseUnits].every((x) => typeof x === 'string' && BASE.test(x)) || typeof l.until !== 'string' || !UTC.test(l.until)) return;
    const head = `Your vault holds ${usdText(l.balanceBaseUnits, d)}; this purchase needs ${usdText(l.totalBaseUnits, d, true)}. Add at least ${usdText(l.shortfallBaseUnits, d, true)} to go ahead.`;
    const until = Date.parse(l.until);
    const day = new Date(until).toISOString().slice(0, 10) === new Date(this.now()).toISOString().slice(0, 10) ? '' : `${new Date(until).toISOString().slice(0, 10)} `;
    const wait = `Crow checks the vault every ${FUNDS_POLL_S} s and carries on with this purchase when the money arrives, until ${day}${hhmm(until)} UTC. Nothing is paid until then.`;
    if (!this.c.owner || !this.ownerRunner) {
      await this.api.post({ channel: job.channel, thread_ts: job.thread, text: line(mention(job.requester), head, wait, 'Ask a vault owner to add funds.') });
      return;
    }
    const unit = 10n ** BigInt(d);
    const whole = ((BigInt(l.shortfallBaseUnits) + unit - 1n) / unit).toString();
    const r = await this.ownerRunner(['fund', this.c.owner.dir, whole, String(Math.floor(until / 1000))]);
    const ap = r.lines[0]?.fund;
    const url = String(ap?.url ?? '');
    const owners = line(...this.c.owner.owners.map((o) => `<@${o}>`));
    if (r.code !== 0 || ap?.action !== 'fund' || !APPROVAL_URL.test(url)) {
      await this.api.post({ channel: job.channel, thread_ts: job.thread, text: line(owners, head, wait, `No add-funds link was made: ${esc(noAddress(r.stderr.trim().split('\n').at(-1) ?? 'no answer'))}`) });
      return;
    }
    const sentence = typeof ap.sentence === 'string' && /^[a-z]+( [a-z]+){2,7}$/.test(ap.sentence) ? ap.sentence : '';
    const check = sentence ? ` The page shows the sentence "${sentence}"; go ahead only if it matches.` : '';
    const body = `${owners} ${head} The page asks for the owner's passkey (Face ID or Touch ID), then adds ${usdText((BigInt(whole) * unit).toString(), d)} by bank transfer or card on Stripe's test page. ${wait}${check}`;
    const ts = await this.api.post({ channel: job.channel, thread_ts: job.thread, text: `${body} <${url.replace(/&/g, '&amp;')}|Add funds with passkey>`, blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: body, verbatim: true } },
      { type: 'actions', elements: [{ type: 'button', action_id: 'crow_owner_open', style: 'primary', text: { type: 'plain_text', text: 'Add funds with passkey' }, url }] },
    ] });
    this.follow({ kind: 'fund', url, until: this.untilOf(ap.expiresAt, until), body, channel: job.channel, ts });
  }

  private async refundCard(job: JobRef, l: J): Promise<void> {
    if (!REQUEST.test(String(l.requestId)) || !/^0x[0-9a-f]{64}$/.test(String(l.commitmentId))) return;
    const approvers = (Array.isArray(l.approvers) ? l.approvers : []).map((a: string) => String(a).split(':').pop()).filter((a: string) => /^[UW][A-Z0-9]+$/.test(a));
    const id = String(l.commitmentId);
    const back = this.exact(l.totalBaseUnits) ?? 'an unread amount';
    const seller = typeof l.vendorName === 'string' && l.vendorName ? l.vendorName : l.vendor;
    const head = `${approvers.map((a: string) => `<@${a}>`).join(' ') || 'An approver'} Tap Approve refund to return ${back} to the vault from deal ${id.slice(0, 10)}…${id.slice(-4)}${seller ? ` with ${esc(seller)}` : ''}. The seller already signed it.`;
    const body = this.text(head, [['deal', id], ['seller', seller], ['price back', this.amount(l.priceBaseUnits)], ['fee back', BASE.test(String(l.totalBaseUnits)) && BASE.test(String(l.priceBaseUnits)) ? this.amount((BigInt(l.totalBaseUnits) - BigInt(l.priceBaseUnits)).toString()) : undefined], ['to', l.to], ['open until', l.expiresAt], ['job', job.jobId]]);
    const ts = await this.api.post({ channel: job.channel, thread_ts: job.thread, text: body.text, blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: body.text, verbatim: true } },
      { type: 'actions', elements: [
        { type: 'button', action_id: 'crow_refund_approve', style: 'primary', text: { type: 'plain_text', text: 'Approve refund' }, value: `${l.requestId}|${job.jobId}` },
        { type: 'button', action_id: 'crow_refund_decline', text: { type: 'plain_text', text: 'Decline' }, value: `${l.requestId}|${job.jobId}` },
      ] },
    ] });
    this.offers.set(String(l.requestId), { channel: job.channel, ts });
    await this.alerts?.post(head, { channel: job.channel, ts: job.thread });
  }

  private async chartPost(job: JobRef, c: J): Promise<void> {
    if (!c || typeof c !== 'object' || !c.file) return;
    const legend = Array.isArray(c.legend) ? c.legend.slice(0, 6).map((x: J) => `${esc(x?.color)} ${esc(x?.name)}`).join(', ') : '';
    const r = await this.runner(['show', this.c.folder, job.jobId, 'chart']);
    if (r.code === 0 && r.stdout.subarray(0, 8).equals(PNG) && r.stdout.length <= 5_000_000) await this.api.upload({ channel: job.channel, thread_ts: job.thread, filename: 'chart.png', bytes: r.stdout, comment: `Chart from the delivered data${legend ? `: ${legend}` : ''}.` });
  }

  private async verifierPost(job: JobRef, v: J, charted = false): Promise<void> {
    if (!v || typeof v !== 'object') return;
    const legend = Array.isArray(v.legend) ? v.legend.slice(0, 6).map((x: J) => `${esc(x?.color)} ${esc(x?.name)}`).join(', ') : '';
    const head = `Verifier: ${defang(esc(v.summary ?? (v.valid ? 'valid' : 'not valid')))}. The agreed checks already settled the payment; this result changes nothing paid.${legend ? ` Chart: ${legend}.` : ''}`;
    if (v.chart && !charted) {
      const r = await this.runner(['show', this.c.folder, job.jobId, 'chart']);
      if (r.code === 0 && r.stdout.subarray(0, 8).equals(PNG) && r.stdout.length <= 5_000_000) {
        await this.api.upload({ channel: job.channel, thread_ts: job.thread, filename: 'joint-angles.png', bytes: r.stdout, comment: head });
        return;
      }
    }
    await this.api.post({ channel: job.channel, thread_ts: job.thread, text: head });
  }

  private async render(job: JobRef, l: J): Promise<void> {
    try {
      if (l.kind === 'approval' && REQUEST.test(String(l.requestId))) {
        const offer = this.offers.get(String(l.requestId));
        const by = String(l.by ?? '').split(':').pop() ?? '';
        const said = l.refund === true
          ? (l.answer === 'fund' ? `Refund approved by <@${by}>` : l.answer === 'skip' ? `Refund declined by <@${by}>. Nothing was signed` : "The seller's signed refund lapsed before the approval. Nothing was signed")
          : l.answer === 'fund' ? `Approved by <@${by}>` : l.answer === 'skip' ? `Declined by <@${by}>` : 'The offer lapsed before the approval';
        if (offer && /^[UW][A-Z0-9]+$/.test(by)) await this.api.update({ channel: offer.channel, ts: offer.ts, text: `${said} at ${hhmm(this.now())} UTC.` });
        return;
      }
      if (l.kind === 'job.start' && l.requester) job.requester = String(l.requester).split(':').pop() ?? job.requester;
      if (typeof l.task === 'string' && l.task) job.task = l.task;
      if (SELLER_LINES.has(String(l.kind))) {
        if (typeof l.vendorName === 'string' && l.vendorName) job.seller = l.vendorName;
        else if (typeof l.vendor === 'string' && l.vendor && !job.seller) job.seller = l.vendor;
      }
      if (l.kind === 'approval.needed') {
        const approvers = (Array.isArray(l.approvers) ? l.approvers : []).map((a: string) => a.split(':').pop()).filter((a: string) => /^[UW][A-Z0-9]+$/.test(a));
        const what = buying(l);
        const seller = typeof l.vendorName === 'string' && l.vendorName ? l.vendorName : l.vendor;
        job.carded = true;
        const head = `${approvers.map((a: string) => `<@${a}>`).join(' ') || 'An approver'} Tap Approve purchase to hold ${this.exact(l.total) ?? 'an unread amount'} for ${esc(TASK.test(String(l.task)) ? l.task : 'a purchase')} from ${esc(seller)}.${mention(job.requester) ? ` Asked by ${mention(job.requester)}.` : ''}`;
        const body = this.text(head, [['buying', what], ['seller', seller], ['amount', this.amount(l.total)], ['deliver by', l.deliverBy], ['why asked', askedWhy(l)], ['open until', l.expiresAt], ['job', job.jobId]]);
        const ts = await this.api.post({ channel: job.channel, thread_ts: job.thread, text: body.text, blocks: [
          { type: 'section', text: { type: 'mrkdwn', text: body.text, verbatim: true } },
          { type: 'actions', elements: [
            { type: 'button', action_id: 'crow_approve', style: 'primary', text: { type: 'plain_text', text: 'Approve purchase' }, value: `${l.requestId}|${job.jobId}` },
            { type: 'button', action_id: 'crow_decline', text: { type: 'plain_text', text: 'Decline' }, value: `${l.requestId}|${job.jobId}` },
            { type: 'button', action_id: 'crow_details', text: { type: 'plain_text', text: 'Details' }, value: `${l.requestId}|${job.jobId}` },
          ] },
        ] });
        if (REQUEST.test(String(l.requestId))) this.offers.set(String(l.requestId), { channel: job.channel, ts });
        await this.alerts?.post(`${head} ${esc(askedWhy(l))}.`, { channel: job.channel, ts: job.thread });
        return;
      }
      if (l.kind === 'refund.needed') return await this.refundCard(job, l);
      if (l.kind === 'refund.settled') {
        await this.api.post({ channel: job.channel, thread_ts: job.thread, ...this.text(`Refund settled: ${this.amount(l.backBaseUnits) ?? 'the hold'} back to the vault, by agreement with the seller.`, [['job', job.jobId], ['deal', l.commitmentId], ['to', l.to], ['transaction', l.tx]]) });
        return;
      }
      if (l.kind === 'refund.unconfirmed') {
        const why = (Array.isArray(l.why) ? l.why : [l.why]).slice(0, 5).map((w: unknown) => String(w ?? '')).join('; ');
        await this.api.post({ channel: job.channel, thread_ts: job.thread, ...this.text('The refund may have been sent, but its settlement is not confirmed yet. Crow follows the deal and reports its end here.', [['job', job.jobId], ['deal', l.commitmentId], ['why', why]]) });
        return;
      }
      if (l.kind === 'refund.refused') {
        const why = (Array.isArray(l.why) ? l.why : [l.why]).slice(0, 5).map((w: unknown) => String(w ?? '')).join('; ');
        await this.api.post({ channel: job.channel, thread_ts: job.thread, ...this.text('Refund not signed. The deal stays held until its deadline.', [['job', job.jobId], ['deal', l.commitmentId], ['why', why]]) });
        return;
      }
      if ((l.kind === 'proposal.sent' || l.kind === 'quote.ask') && typeof l.budgetBaseUnits === 'string' && /^\d+$/.test(l.budgetBaseUnits)) job.budget = l.budgetBaseUnits;
      if (l.kind === 'proposal.sent') {
        const who = esc(l.vendorName ?? l.vendor ?? 'the seller');
        await this.api.post({ channel: job.channel, thread_ts: job.thread, ...this.text(`Proposal sent to ${who}: ${this.amount(l.priceBaseUnits) ?? 'a price'} for the work, plus the ${this.amount(l.feeBaseUnits) ?? 'adjudication'} fee. Waiting for their approval and offer.`, [['job', job.jobId], ['request', l.requestId], ['open until', l.expiresAt]]) });
        return;
      }
      if (l.kind === 'quote.waiting') {
        const hours = typeof l.waitSec === 'number' ? Math.max(1, Math.round(l.waitSec / 3600)) : null;
        await this.api.post({ channel: job.channel, thread_ts: job.thread, text: `Waiting for the seller's approval of the proposed price. Crow keeps asking${hours ? ` for up to ${hours} h` : ''}; nothing is paid until an offer arrives and passes your rules.` });
        return;
      }
      if (l.kind === 'offer.received') {
        const who = esc(l.vendorName ?? l.vendor ?? 'the seller');
        const counter = l.counter === true ? ` A counter-offer: you proposed ${this.amount(l.proposedPriceBaseUnits) ?? 'another price'}.` : '';
        await this.api.post({ channel: job.channel, thread_ts: job.thread, ...this.text(`Offer received from ${who} at ${this.amount(l.priceBaseUnits) ?? 'an unread price'}.${counter} Checking it against your rules.`, [['job', job.jobId], ['total hold', this.amount(l.totalBaseUnits)], ['deal', l.commitmentId]]) });
        const total = this.amount(l.totalBaseUnits) ?? this.amount(l.priceBaseUnits) ?? 'an unread amount';
        const budget = this.amount(job.budget);
        await this.alerts?.post(`${l.counter === true ? `Counter-offer from ${who}` : `Proposal approved by ${who}`}: offer for ${esc(job.task ?? 'a purchase')} at ${total} in total${budget ? ` against a budget of ${budget}` : ''}${l.counter === true ? `; you proposed ${this.amount(l.proposedPriceBaseUnits) ?? 'another price'}` : ''}.`, { channel: job.channel, ts: job.thread });
        return;
      }
      if (l.kind === 'held') {
        await this.api.post({ channel: job.channel, thread_ts: job.thread, ...this.text('Payment held, pending delivery verification.', [['job', job.jobId], ['state', 'held'], ['amount', this.amount(l.holdBaseUnits)], ['deliver by', l.deliverBy]]) });
        await this.alerts?.post(`Payment held: ${this.amount(l.holdBaseUnits) ?? 'an unread amount'} for ${esc(job.task ?? 'a purchase')} from ${esc(job.seller ?? l.seller ?? 'the seller')}, pending delivery verification.`, { channel: job.channel, ts: job.thread });
        return;
      }
      if (l.kind === 'funds.needed') return await this.fundsNeeded(job, l);
      if (l.kind === 'funds.arrived' && typeof l.balanceBaseUnits === 'string' && BASE.test(l.balanceBaseUnits)) {
        await this.api.post({ channel: job.channel, thread_ts: job.thread, text: `Funds arrived: your vault holds ${usdText(l.balanceBaseUnits, this.c.token?.decimals ?? 6)}. Carrying on with this purchase.` });
        return;
      }
      if (l.kind !== 'job.end') return;
      if (l.state === 'refused' && l.sellerConsent && typeof l.sellerConsent === 'object') return await this.askConsent(job, l.sellerConsent);
      const state = String(l.state);
      if (state === 'needs_approval') return;
      if (state === 'released' || state === 'settled') {
        const w = l.work ?? {};
        const rows: Array<[string, unknown]> = [['job', job.jobId], ['state', state], ['amount', this.amount(l.paidBaseUnits)], ['work', w.bytes !== undefined ? `${w.bytes} bytes, SHA-256 ${w.sha256}` : 'none'], ['deal', l.commitmentId]];
        const head = line(mention(job.requester), 'Delivered and paid.');
        await this.alerts?.post(`Delivered and paid: ${esc(l.task ?? job.task ?? 'a purchase')} from ${esc(job.seller ?? 'the seller')}, ${this.amount(l.paidBaseUnits) ?? 'an unread amount'}, ${state === 'settled' ? 'settled' : 'released'}.`, { channel: job.channel, ts: job.thread });
        if (this.c.deliver === 'file' && w.bytes !== undefined && w.bytes <= this.c.maxFileBytes) {
          const r = await this.runner(['show', this.c.folder, job.jobId, 'work']);
          if (r.code === 0 && r.stdout.length === w.bytes) {
            await this.api.upload({ channel: job.channel, thread_ts: job.thread, filename: workName(String(l.task ?? job.jobId), r.stdout), bytes: r.stdout, comment: this.text(head, rows).text });
            await this.chartPost(job, l.chart);
            await this.verifierPost(job, l.verify, Boolean(l.chart?.file));
            return;
          }
        }
        await this.api.post({ channel: job.channel, thread_ts: job.thread, ...this.text(head, rows) });
        await this.chartPost(job, l.chart);
        await this.verifierPost(job, l.verify, Boolean(l.chart?.file));
        return;
      }
      if (state === 'refunded' && l.refund?.byAgreement === true) {
        await this.alerts?.post(`Refunded by agreement: ${esc(l.task ?? job.task ?? 'a purchase')}${job.seller ? ` from ${esc(job.seller)}` : ''}, ${this.amount(l.refund.backBaseUnits) ?? 'the hold'} back to the vault.`, { channel: job.channel, ts: job.thread });
        await this.api.post({ channel: job.channel, thread_ts: job.thread, ...this.text(line(mention(job.requester), `Refunded by agreement with the seller: ${this.amount(l.refund.backBaseUnits) ?? 'the hold'} back to the vault.`), [['job', job.jobId], ['state', state], ['amount back', this.amount(l.refund.backBaseUnits)], ['deal', l.commitmentId]]) });
        return;
      }
      const why = state === 'not_bought' && l.fundsLapsed === true ? (l.restarted === true ? FUNDS_RESTARTED : FUNDS_LAPSED) : state === 'declined' ? 'declined by an approver' : state === 'vault_refused' ? 'the vault refused the payment' : state === 'refunded' ? 'refunded, because the delivery failed the agreed checks' : state === 'not_bought' ? 'no purchase was made' : state === 'refused' ? 'refused by your rules' : 'the purchase did not finish';
      const outcome = String(l.outcome ?? why);
      const sellerSaid = typeof l.sellerSaid === 'string' && l.sellerSaid.trim() ? Array.from(l.sellerSaid).slice(0, 200).join('') : undefined;
      const cause = typeof l.sellerCauseText === 'string' && CAUSE_TEXT.test(l.sellerCauseText) ? ` ${esc(job.seller ?? 'The seller')} could not price it: ${l.sellerCauseText}.` : '';
      const said = `${cause}${sellerSaid ? ` The seller said, quoted as written: ` + '`' + esc(sellerSaid).replace(/`/g, "'") + '`' : ''}`;
      const late = state === 'refused' || state === 'not_bought' ? lateLine(l.late) : undefined;
      const noOffer = state === 'not_bought' && /^no offer: no offer from the seller within (\d+) s/.exec(outcome);
      if (noOffer) await this.alerts?.post(`No offer: ${esc(job.seller ?? 'the seller')} sent no offer for ${esc(job.task ?? 'a purchase')} before the wait ended (${Math.round(Number(noOffer[1]) / 60)} min). Nothing was paid.`, { channel: job.channel, ts: job.thread });
      else if (state !== 'declined' && !(job.rehearsed && !job.carded && (state === 'refused' || state === 'not_bought'))) await this.alerts?.post(`${state === 'refunded' ? 'Refunded' : 'Not bought'}: ${esc(job.task ?? 'a purchase')}${job.seller ? ` from ${esc(job.seller)}` : ''}. ${late ? `The ${late.slice(4)}.` : esc(outcome).slice(0, 200)}${said}`, { channel: job.channel, ts: job.thread });
      await this.api.post({ channel: job.channel, thread_ts: job.thread, ...this.text(line(mention(job.requester), `Not bought: ${late ?? why}.${said}`), [['job', job.jobId], ['state', state], ['why', l.outcome], ['amount', state === 'refunded' ? this.amount(l.paidBaseUnits) : this.amount('0')]]) });
    } catch (e) {
      this.log(`render failed for ${job.jobId}: ${(e as Error).message}`);
    }
  }
}

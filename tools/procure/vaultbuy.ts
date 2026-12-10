import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FollowResult, FundResult, InboxSent, QuoteExtra, QuoteResult, RefundCheck, RefundDone, VaultClient } from './runner.ts';
import { fill, type Offer, type Task } from './rules.ts';
import { quotedWords } from '../../examples/plain.ts';
import { causeFromClient, causeOf } from './cause.ts';
import { addressOfKey } from '../../examples/procure-chain.ts';
import { commitmentIdOf, jcsHash } from '../../examples/verify.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface VaultBuyOptions {
  checkout: string;
  commit: string;
  env: Record<string, string>;
  credential?: (name: string) => string | undefined;
  log?: (line: string) => void;
  node?: string;
  fetch?: typeof fetch;
}

export function pinProblem(checkout: string, commit: string): string | null {
  const git = (args: string[]) => spawnSync('git', ['-C', checkout, ...args], { encoding: 'utf8' });
  const head = git(['rev-parse', 'HEAD']);
  if (head.status !== 0) return `${checkout} is not a git checkout of the vault client`;
  if (head.stdout.trim() !== commit) return `the vault client in ${checkout} is at ${head.stdout.trim().slice(0, 12)}, not the pinned ${commit.slice(0, 12)}`;
  if (git(['status', '--porcelain', '--untracked-files=no']).stdout.trim() !== '') return `the vault client in ${checkout} has local changes`;
  return null;
}

export function lastJson(stdout: string): J {
  for (const line of stdout.trim().split('\n').reverse()) {
    try {
      const v = JSON.parse(line);
      if (v && typeof v === 'object') return v;
    } catch {}
  }
  return null;
}

const QUOTE_STOP = [/^Stopped before funding: /, /^vault-buy approve 0x[0-9a-fA-F]{64} \d+$/];
export const quoteLog = (line: string): string | null => (QUOTE_STOP.some((re) => re.test(line.trim())) ? null : line);

const INBOX = join(dirname(fileURLToPath(import.meta.url)), 'vault-offer.ts');
const lc = (x: unknown) => String(x ?? '').toLowerCase();

export interface Card {
  seller: string;
  to: string;
  key: string;
  offers: string[];
}

export function readCard(raw: J, seller: string, offer?: string): Card | string {
  if (!raw || typeof raw !== 'object') return 'the card is not a JSON object';
  if (lc(raw.seller) !== lc(seller)) return `the card names seller ${String(raw.seller ?? 'none').replace(/[^\x20-\x7e]/g, '?').slice(0, 60)}, not the approved ${lc(seller)}`;
  const intake = raw.intake ?? {};
  if (typeof intake.encryptionPublicKey !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(intake.encryptionPublicKey)) return 'the card names no x25519 encryptionPublicKey';
  if (intake.scheme !== undefined && intake.scheme !== 'x25519-xsalsa20poly1305') return 'the card names another encryption scheme';
  const to = intake.address === undefined ? lc(raw.seller) : lc(intake.address);
  if (!/^0x[0-9a-f]{40}$/.test(to)) return 'the card\'s intake address is not an address';
  const offers = Array.isArray(raw.offers) ? raw.offers.map((x: J) => String(x?.id ?? '')).filter(Boolean) : [];
  if (offer !== undefined && offers.length > 0 && !offers.includes(offer)) return `the card lists no offer ${offer}`;
  return { seller: lc(raw.seller), to, key: intake.encryptionPublicKey, offers };
}

async function readJson(res: Response, what: string, cap = 65_536): Promise<J> {
  const reader = res.body?.getReader();
  if (!reader) throw new Error(`${what} has no body`);
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > cap) {
      await reader.cancel().catch(() => {});
      throw new Error(`${what} is over ${Math.round(cap / 1024)} KiB`);
    }
    parts.push(value);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}

async function fetchCard(url: string, get: typeof fetch = fetch): Promise<J> {
  const res = await get(url, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`the card at ${new URL(url).host} answered ${res.status}`);
  return readJson(res, 'the card');
}

export async function validateOrder(url: string, orderText: string, get: typeof fetch = fetch): Promise<string | null> {
  const host = new URL(url).host;
  let res: Response;
  let body: J;
  try {
    res = await get(url, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ orderText }), signal: AbortSignal.timeout(20_000) });
    body = await readJson(res, 'the validation answer').catch(() => null);
  } catch (e) {
    return `the seller's validation at ${host} could not be reached: ${tail((e as Error).message, 120)}`;
  }
  if (res.ok && body?.ok === true) return null;
  const errors = Array.isArray(body?.errors) ? body.errors.slice(0, 5).map((x: J) => quotedWords(typeof x === 'string' ? x : x?.message ?? x?.error, 120)).filter(Boolean).join('; ') : '';
  if (body?.ok === false) return `the seller's validation refused the order${errors ? `: ${errors}` : ''}`;
  return `the seller's validation at ${host} answered ${res.status} without a verdict`;
}

const without = (o: J, keys: string[]): J => Object.fromEntries(Object.entries(o ?? {}).filter(([k]) => !keys.includes(k)));

export async function sealedChecksOf(operators: string[], id: string, get: typeof fetch = fetch): Promise<J> {
  for (const api of operators) {
    try {
      const res = await get(`${api}/v1/commitments/${lc(id)}/terms`, { redirect: 'error', signal: AbortSignal.timeout(20_000) });
      if (!res.ok) continue;
      const terms = without(await readJson(res, 'the terms', 1_048_576), ['id', 'signatures']);
      if (lc(commitmentIdOf(terms)) !== lc(id)) continue;
      const acceptance = terms.acceptance;
      if (!acceptance || typeof acceptance !== 'object' || Array.isArray(acceptance)) continue;
      const pruned = terms.prunedTerms?.acceptanceHash;
      if (pruned !== undefined && lc(pruned) !== lc(jcsHash(acceptance))) continue;
      return acceptance.sealedChecks ?? null;
    } catch {}
  }
  return undefined;
}

export const gist = (s: string, n = 300) => {
  const lines = s.trim().split('\n').map((l) => l.trim()).filter(Boolean);
  const hit = lines.find((l) => /insufficient funds|exceeds the balance|reverted|refused|not enough|nonce too low|replacement transaction/i.test(l)) ?? lines.find((l) => /error|failed|cannot/i.test(l) && !/^[0-9a-fx]{40,}$/i.test(l));
  return (hit ?? lines.slice(-3).join(' ')).replace(/[^\x20-\x7e]/g, '?').slice(0, n);
};

const tail = (s: string, n = 400) => s.trim().split('\n').slice(-3).join(' ').replace(/[^\x20-\x7e]/g, '?').slice(-n);

export function keyFileProblem(env: Record<string, string | undefined>): string | null {
  if (env['CREST_KEY_FILE'] === undefined) return null;
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(env['CREST_KEY_FILE'], 'utf8'))?.privateKey; } catch { raw = undefined; }
  const want = String(env['CREST_AGENT'] ?? '').toLowerCase();
  if (typeof raw !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(raw) || !/^0x[0-9a-f]{40}$/.test(want) || addressOfKey(raw) !== want) return 'CREST_KEY_FILE does not hold the key of CREST_AGENT, the agent whose grant the runner checked against its rules: nothing is sent';
  return null;
}

export function vaultBuyClient(o: VaultBuyOptions): VaultClient {
  const run = (args: string[], extra: Record<string, string> = {}, shown: (line: string) => string | null = (l) => l, script = join(o.checkout, 'client/vault-buy.ts'), stdin?: string): Promise<{ code: number | null; stdout: string; stderr: string }> => {
    const pin = pinProblem(o.checkout, o.commit);
    if (pin) return Promise.resolve({ code: 2, stdout: '', stderr: `${pin}: nothing is sent` });
    const wrongKey = keyFileProblem({ ...o.env, ...extra });
    if (wrongKey) return Promise.resolve({ code: 2, stdout: '', stderr: wrongKey });
    return new Promise((resolve) => {
      const child = spawn(o.node ?? process.execPath, ['--no-warnings', script, ...args], { env: { ...o.env, ...extra }, stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
      if (stdin !== undefined) child.stdin!.end(stdin);
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
      child.stderr.on('data', (d: Buffer) => {
        stderr += d.toString();
        for (const l of d.toString().split('\n')) {
          const kept = l.trim() ? shown(l) : null;
          if (kept) o.log?.(kept.slice(0, 2000));
        }
      });
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
  };
  const httpQuote = async (task: Task, seller: string, scope: J, x: QuoteExtra): Promise<QuoteResult> => {
    const q = task.quote!;
    const credential = q.credentialEnv ? o.credential?.(q.credentialEnv) : undefined;
    if (q.credentialEnv && !credential) return { ok: false, reason: `the task needs ${q.credentialEnv} in the runner's environment: nothing was asked` };
    const input = { url: q.url, scope, ...(q.options !== undefined ? { options: fill(q.options, x.values ?? {}) } : {}), ...(q.defaults ? { defaults: q.defaults } : {}), waitSec: q.waitSec ?? 60 };
    const progress = (l: string) => {
      if (!l.startsWith('PROGRESS ')) return l;
      try {
        const j = JSON.parse(l.slice(9));
        if (j?.kind === 'quote.waiting') x.progress?.('quote.waiting', { status: Number(j.status), detail: String(j.detail ?? '').slice(0, 120), waitSec: input.waitSec });
      } catch {}
      return null;
    };
    const got = await run(['quote'], { CROW_SELLER: seller, CREST_CLIENT_DIR: o.checkout, ...(credential ? { CROW_QUOTE_CREDENTIAL: credential } : {}) }, progress, INBOX, JSON.stringify(input));
    const j = lastJson(got.stdout);
    const sellerSaid = got.code === 4 && j?.refused === true ? quotedWords(j.sellerReason) : undefined;
    const sellerCause = got.code === 4 ? causeOf(j?.sellerCause, input.waitSec) : undefined;
    if (sellerSaid !== undefined) return { ok: false, reason: 'the seller refused to quote: nothing was paid', sellerSaid, ...(sellerCause ? { sellerCause } : {}) };
    if (got.code === 4 && j?.stopped && sellerCause) return { ok: false, reason: `the seller could not price this scope (answer ${j.lastStatus}): nothing was paid`, sellerCause };
    if (got.code === 4 && j?.noOffer) return { ok: false, reason: `the seller gave no quote within ${input.waitSec} s (last answer ${j.lastStatus}): nothing was paid`, ...(sellerCause ? { sellerCause } : {}) };
    if (got.code !== 3 || j?.approval !== 'needed') return { ok: false, reason: `the quote could not be read: ${tail(got.stderr)}` };
    const check = j.vault?.check ?? {};
    return { ok: true, offer: j as Offer, vaultAllows: check.allows === true, ...(check.said ? { vaultSaid: String(check.said) } : {}) };
  };
  const inboxQuote = async (task: Task, seller: string, scope: J, budget: bigint, x: QuoteExtra): Promise<QuoteResult> => {
    const inbox = task.inbox!;
    let card: Card | string;
    try {
      card = readCard(await fetchCard(inbox.card, o.fetch), seller, inbox.offer);
    } catch (e) {
      return { ok: false, reason: `the seller's card could not be read: ${tail((e as Error).message, 200)}` };
    }
    if (typeof card === 'string') return { ok: false, reason: `${card}: nothing was proposed` };
    if (!x.adjudicators) return { ok: false, reason: 'the rules name no adjudicators: nothing was proposed' };
    if (inbox.validate) {
      const refused = await validateOrder(inbox.validate, String(scope?.orderText ?? ''), o.fetch);
      if (refused) return { ok: false, reason: `${refused}: nothing was proposed` };
      x.progress?.('order.validated', { host: new URL(inbox.validate).host });
    }
    const values = x.values ?? {};
    const input = {
      to: card.to, cardKey: card.key, ...(inbox.offer ? { offer: inbox.offer } : {}), want: task.description, budget: budget.toString(),
      ...(inbox.price ? { price: inbox.price } : {}),
      deliverable: fill(task.expect.deliverable ?? {}, values), checks: fill(task.expect.checks, values), adjudicators: x.adjudicators,
      ...(scope && typeof scope === 'object' ? { scope } : {}),
      expiresInSec: Math.max(inbox.waitSec, 600),
    };
    const env = { CROW_SELLER: card.seller, CREST_CLIENT_DIR: o.checkout };
    const sent = await run(['propose'], env, (l) => l, INBOX, JSON.stringify(input));
    const p = lastJson(sent.stdout);
    if (sent.code !== 0 || p?.proposed !== true) return { ok: false, reason: `the proposal was not sent: ${p?.posted ? JSON.stringify(p.posted).slice(0, 300) : tail(sent.stderr)}` };
    x.progress?.('proposal.sent', { requestId: p.requestId, to: p.to, priceBaseUnits: p.price, feeBaseUnits: p.fee, budgetBaseUnits: p.budget, expiresAt: p.expiresAt, operators: p.posted.filter((y: J) => y.status === 200).length });
    const proposal: InboxSent = { purchase: String(p.purchase), requestId: String(p.requestId), price: String(p.price) };
    x.proposed?.(proposal);
    return awaitInbox(card.seller, proposal, inbox.waitSec, x);
  };
  const awaitInbox = async (seller: string, sent: InboxSent, waitSec: number, x: QuoteExtra): Promise<QuoteResult> => {
    const got = await run(['await', sent.purchase, String(waitSec)], { CROW_SELLER: lc(seller), CREST_CLIENT_DIR: o.checkout }, (l) => l, INBOX);
    const j = lastJson(got.stdout);
    const declinedWith = got.code === 4 && j?.refused === true ? quotedWords(j.sellerReason) : undefined;
    if (declinedWith !== undefined) return { ok: false, reason: 'the seller declined the proposal: nothing was paid', sellerSaid: declinedWith };
    if (got.code === 4 && j?.noOffer) return { ok: false, reason: `no offer from the seller within ${waitSec} s: nothing was paid` };
    if (got.code !== 3 || j?.approval !== 'needed') return { ok: false, reason: `the offer could not be read: ${tail(got.stderr)}` };
    const check = j.vault?.check ?? {};
    x.progress?.('offer.received', { requestId: sent.requestId, commitmentId: j.commitmentId, priceBaseUnits: j.price?.amount, totalBaseUnits: j.fees?.total?.amount, proposedPriceBaseUnits: sent.price, counter: String(j.price?.amount) !== String(sent.price) });
    return { ok: true, offer: j as Offer, vaultAllows: check.allows === true, ...(check.said ? { vaultSaid: String(check.said) } : {}) };
  };
  const operators = String(o.env['HOLDBACK_OPERATORS'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const sealed = async (r: QuoteResult): Promise<QuoteResult> => {
    if (!r.ok) return r;
    const offer = without(r.offer, ['sealedChecks']);
    const seen = await sealedChecksOf(operators, String(offer.commitmentId), o.fetch);
    return { ...r, offer: { ...offer, ...(seen !== undefined ? { sealedChecks: seen } : {}) } as Offer };
  };
  const anyQuote = async (task: Task, seller: string, scope: J, budget: bigint, x: QuoteExtra): Promise<QuoteResult> => {
    if (task.inbox) return inboxQuote(task, seller, scope, budget, x);
    if (!task.quote) return { ok: false, reason: 'the task names no quote' };
    if (task.quote.options !== undefined || task.quote.waitSec !== undefined) return httpQuote(task, seller, scope, x);
    const credential = task.quote.credentialEnv ? o.credential?.(task.quote.credentialEnv) : undefined;
    if (task.quote.credentialEnv && !credential) return { ok: false, reason: `the task needs ${task.quote.credentialEnv} in the runner's environment: nothing was asked` };
    const r = await run([task.quote.url, JSON.stringify(scope), budget.toString(), ...(task.quote.defaults ? [task.quote.defaults] : [])], { CROW_SELLER: seller, ...(credential ? { CROW_QUOTE_CREDENTIAL: credential } : {}) }, quoteLog);
    const j = lastJson(r.stdout);
    if ((r.code === 3 && j?.approval === 'needed') || (r.code === 1 && j?.approval === 'over-budget')) {
      const check = j.vault?.check ?? {};
      return { ok: true, offer: j as Offer, vaultAllows: check.allows === true, ...(check.said ? { vaultSaid: String(check.said) } : {}) };
    }
    const answered = causeFromClient(r.stderr);
    if (answered) return { ok: false, reason: `the seller's quote route answered ${answered.status}: nothing was paid`, ...(answered.cause ? { sellerCause: answered.cause } : {}) };
    return { ok: false, reason: `vault-buy exited ${r.code}: ${tail(r.stderr)}` };
  };
  return {
    async quote(task: Task, seller: string, scope: J, budget: bigint, x: QuoteExtra = {}): Promise<QuoteResult> {
      return sealed(await anyQuote(task, seller, scope, budget, x));
    },
    async adopt(task: Task, seller: string, sent: InboxSent, waitSec: number, x: QuoteExtra = {}): Promise<QuoteResult> {
      if (!task.inbox) return { ok: false, reason: 'the task takes no inbox offers' };
      return sealed(await awaitInbox(seller, sent, waitSec, x));
    },
    async fund(commitmentId: string, max: bigint): Promise<FundResult> {
      const r = await run(['approve', commitmentId, max.toString(), '--stop-after-funding']);
      const j = lastJson(r.stdout);
      if (r.code === 0 && j?.funded === true) return { ok: true, tx: String(j.tx) };
      if (r.code === 5 && j?.refused) return { ok: false, refused: String(j.refused), said: String(j.said ?? '') };
      return { ok: false, refused: r.code === 5 ? 'refused' : 'error', said: `vault-buy exited ${r.code}: ${gist(r.stderr)}` };
    },
    async limits(): Promise<J> {
      const r = await run(['limits']);
      return lastJson(r.stdout) ?? { error: `vault-buy exited ${r.code}: ${tail(r.stderr)}` };
    },
    async open(commitmentId: string, file: string) {
      const r = await run(['open', commitmentId, file], { CREST_CLIENT_DIR: o.checkout }, (l) => l, INBOX);
      const j = lastJson(r.stdout);
      if (r.code === 0 && j?.opened === true) return { ok: true as const, bytes: Number(j.bytes), sha256: String(j.plaintextSha256) };
      return { ok: false as const, why: String(j?.why ?? `exit ${r.code}: ${tail(r.stderr)}`) };
    },
    async refundCheck(commitmentId: string, answer: J): Promise<RefundCheck> {
      const r = await run(['refund', 'check', commitmentId], { CREST_CLIENT_DIR: o.checkout }, (l) => l, INBOX, JSON.stringify(answer));
      const j = lastJson(r.stdout);
      if (r.code === 0 && j?.ok === true && j.plan && typeof j.plan === 'object') return { ok: true, plan: { price: String(j.plan.price), total: String(j.plan.total), to: String(j.plan.to), seller: String(j.plan.seller), nonce: String(j.plan.nonce), expiresAt: String(j.plan.expiresAt) } };
      if (Array.isArray(j?.problems) && j.problems.length) return { ok: false, problems: j.problems.slice(0, 20).map((x: unknown) => String(x)) };
      return { ok: false, problems: [`the refund could not be checked: ${gist(r.stderr)}`] };
    },
    async refund(commitmentId: string, answer: J): Promise<RefundDone> {
      const r = await run(['refund', 'submit', commitmentId], { CREST_CLIENT_DIR: o.checkout }, (l) => l, INBOX, JSON.stringify(answer));
      const j = lastJson(r.stdout);
      if (r.code === 0 && j?.refunded === true) return { ok: true, state: String(j.state), ...(typeof j.tx === 'string' ? { tx: j.tx } : {}) };
      if (Array.isArray(j?.problems) && j.problems.length) return { ok: false, refused: j.problems.slice(0, 20).map((x: unknown) => String(x)).join('; '), ...(j.sent === true ? { sent: true } : {}) };
      return { ok: false, refused: `the signing step stopped without an answer (exit ${r.code}: ${gist(r.stderr)}), so whether it sent the refund is unknown`, sent: true };
    },
    async follow(commitmentId: string): Promise<FollowResult> {
      const r = await run(['resume', commitmentId]);
      const j = lastJson(r.stdout);
      if (!j?.outcome) return { outcome: `not followed: vault-buy exited ${r.code}: ${tail(r.stderr)}` };
      return { outcome: String(j.outcome), ...(j.saved?.work ? { work: String(j.saved.work) } : {}), ...(j.transactions ? { transactions: j.transactions } : {}) };
    },
  };
}

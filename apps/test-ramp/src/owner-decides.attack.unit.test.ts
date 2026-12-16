/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import vm from 'node:vm';
import { deflateRawSync } from 'node:zlib';
import { encodeAbiParameters, decodeFunctionData, parseAbi, toFunctionSelector, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const A = (b: string) => `0x${b.repeat(20)}` as Hex;
const [FACTORY, TOKEN, MODULE, PAYEE, WALLET, VAULT, RULES] = [A('f1'), A('c3'), A('b2'), A('ee'), A('aa'), A('a1'), A('d4')];
const gate: { wait?: Promise<void> } = {};
const UNTIL = Math.floor(Date.now() / 1000) + 3600;
vi.mock('./chain.ts', () => ({ connectChain: async () => ({ isFundableVault: async () => true, mint: async () => '0x' }) }));
const DEAL = `0x${'d1'.repeat(32)}` as Hex, DELIVERY = `0x${'0d'.repeat(32)}` as Hex, DIGEST = `0x${'77'.repeat(32)}` as Hex, NONE = `0x${'00'.repeat(32)}` as Hex;
const COIN = { token: 't', amount: '1' };
const PRUNED = {
  schemaVersion: 'x', clubId: 'x', rulebookHash: 'x', buyer: 'x', seller: 'x', buyerPaymentAddress: 'x', sellerPayoutAddress: 'x', price: COIN, prunedTerms: { deliverableHash: 'x', acceptanceHash: 'x' },
  adjudication: { adjudicator: 'x', fallbackAdjudicator: 'x', appealAdjudicator: 'x', policyId: 'x', fee: COIN, registryHash: 'x', policyHash: 'x' },
  timing: { offerExpiresAt: 'x', fundBy: 'x', deliverBy: 'x', judgeBy: 'x', fallbackBy: 'x', appealWindowSec: 0, appealDecideSec: 1, rejectGraceSec: 1, maxSubmissions: 1 },
  settlement: { mode: 'x', token: 'x', release: 'x' }, remedy: { onReject: 'x' }, disclosure: { level: 'x' }, buyerEncryptionPublicKey: 'x', nonce: 'x', createdAt: 'x',
};
const VIEW = { kind: 'pay', stage: 'rejected', price: '$10.00', fee: '$1.00', feeBack: false, toSeller: '$10.00', toVault: '$0.00', file: true, decideBy: UNTIL, returnsAt: UNTIL, deliverBy: 1, live: false, check: { deal: DEAL, deliverable: NONE, acceptance: NONE, record: null, deliveryHash: DELIVERY } };
vi.mock('./deal-payment.ts', async (orig) => ({
  ...(await orig<typeof import('./deal-payment.ts')>()),
  readPayment: async (ask: any) => {
    await gate.wait;
    if (state.payee === A('00')) throw new RangeError('You turned off payments for this vault');
    return { agent: AGENT.address, approval: '0xdeadbeef', digest: DIGEST, toSeller: 10_000_000n, relay: { path: '/x', body: {} }, view: { ...VIEW, live: ask.deal !== DEAL } };
  },
  sendRelay: async () => { state.relayed++; return false; },
}));
const AGENT = privateKeyToAccount(generatePrivateKey());
const sel = (s: string) => toFunctionSelector(s);
const state = { payee: PAYEE as string, sent: 0, relayed: 0, fee: 1n, approval: NONE as string, stage: 8n };
const w = (x: string | bigint) => (typeof x === 'bigint' ? x.toString(16) : x.slice(2)).padStart(64, '0');
function rpc(method: string, params: any[]): unknown {
  if (method === 'eth_chainId') return '0x7a69';
  if (method === 'eth_getCode') return '0x60';
  if (method === 'eth_estimateGas') return '0x20000';
  if (method === 'eth_getBalance') return '0x56bc75e2d63100000';
  if (method === 'eth_gasPrice' || method === 'eth_maxPriorityFeePerGas') return `0x${state.fee.toString(16)}`;
  if (method === 'eth_blockNumber') return '0x10';
  if (method === 'eth_getTransactionCount') return '0x0';
  if (method === 'eth_getBlockByNumber') return { number: '0x10', baseFeePerGas: '0x1', timestamp: '0x1', transactions: [], gasLimit: '0x1c9c380', hash: `0x${'01'.repeat(32)}` };
  if (method === 'eth_sendRawTransaction') { state.sent++; return `0x${'ab'.repeat(32)}`; }
  if (method === 'eth_getTransactionReceipt') throw new Error('upstream unavailable');
  if (method === 'eth_call') {
    const s = params[0].data.slice(0, 10);
    if (s === sel('ownerAtIndex(uint256)')) return encodeAbiParameters([{ type: 'bytes' }], [OWNER_KEY]);
    const table: Record<string, string> = {
      [sel('payee()')]: w(PAYEE), [sel('payeeOf(address)')]: w(state.payee), [sel('principal()')]: w(WALLET), [sel('RULES()')]: w(RULES),
      [sel('isVault(address)')]: w(1n), [sel('grantOf(address)')]: w(7n), [sel('getOpen(bytes32)')]: w(7n) + w(1n) + w(MODULE), [sel('parent()')]: w(0n), [sel('signsFor(address,uint256)')]: w(1n), [sel('dealOf(bytes32)')]: w(state.stage) + w(1n) + w(1n) + w(0n) + w(0n) + w(1n), [sel('deliveryHashOf(bytes32)')]: w(DELIVERY), [sel('returnedOf(bytes32,bytes32)')]: w(0n), [sel('approvalOf(address,bytes32)')]: w(state.approval) + w(WALLET), [sel('getNonce(address,uint192)')]: w(0n),
    };
    return `0x${table[s] ?? ''}`;
  }
  throw new Error(`no ${method}`);
}
const server = createServer(async (req, res) => {
  const c: Buffer[] = []; for await (const x of req) c.push(x as Buffer);
  const one = (q: any) => { try { return { jsonrpc: '2.0', id: q.id, result: rpc(q.method, q.params) }; } catch (e) { return { jsonrpc: '2.0', id: q.id, error: { code: q.method === 'eth_fillTransaction' ? -32601 : 3, message: (e as Error).message } }; } };
  const b = JSON.parse(Buffer.concat(c).toString());
  res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(Array.isArray(b) ? b.map(one) : one(b)));
});
let url = '';
beforeAll(async () => { await new Promise<void>((d) => server.listen(0, '127.0.0.1', d)); url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; });
afterAll(() => { server.close(); });
beforeEach(() => { state.payee = PAYEE; state.sent = 0; state.relayed = 0; state.approval = NONE; state.stage = 8n; delete gate.wait; });

async function boot(deals?: { initial: Array<[string, any]>; save(key: string, record: any): void }) {
  const { createApp } = await import('./app.ts');
  const { memoryStore } = await import('./store.ts');
  const { requestMessage } = await import('./codes.ts');
  const ops = new Map<string, any>();
  const app = await createApp({ ...(deals ? { deals } : {}), pages: { home: '', request: '' }, env: { STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x', RAMP_RPC_URL: url, RAMP_GAS_KEY: `0x${'11'.repeat(32)}`, RAMP_FACTORY: FACTORY, RAMP_TOKEN: TOKEN, RAMP_MODULE: MODULE, RAMP_ORIGIN: 'https://a.test', RAMP_DISCOVERY: 'http://127.0.0.1:1/x,http://127.0.0.1:2/x' }, store: memoryStore(), vaultIndex: { initial: [], save: () => {} }, requests: { initial: [], save: () => {} }, pendingOps: { initial: [], save: (h, e) => void (e ? ops.set(h, e) : ops.delete(h)) } });
  const call = async (path: string, body: unknown, method = 'POST') => { const r = await app(new Request(`https://a.test${path}`, { method, headers: { 'content-type': 'application/json' }, ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) }), '1.2.3.4'); return { status: r.status, json: await r.json() as any }; };
  const open = async (extra: Record<string, string> = {}) => {
    const query = new URLSearchParams({ action: 'pay-rejected', vault: VAULT, deal: DEAL, nonce: `0x${'05'.repeat(32)}`, until: String(UNTIL), agentSig: `0x${'1b'.repeat(65)}`, terms: Buffer.from(JSON.stringify(PRUNED)).toString('base64url'), ...extra }).toString();
    const expiresAt = UNTIL;
    const r = await call('/requests', { query, agent: AGENT.address, expiresAt, signature: await AGENT.signMessage({ message: requestMessage(query, expiresAt) }) });
    if (r.status !== 201) throw new Error(JSON.stringify(r));
    return String(r.json.url).split('/a/')[1]!;
  };
  const raw = (path: string) => app(new Request(`https://a.test${path}`), '1.2.3.4');
  return { call, open, ops, raw, sendApproved: app.sendApproved };
}
const BATCH = parseAbi(['struct Call { address target; uint256 value; bytes data; }', 'function execute(address target, uint256 value, bytes data) payable', 'function executeBatch(Call[] calls) payable']);

describe('the approval page, when the owner decides on a deal', () => {
  it('attack.rejected-approval-reenables-payments: the passkey signs one call to the payment module and nothing else', async () => {
    const { call, open, ops } = await boot();
    const code = await open();
    await call('/r/prepare-action', { code });
    const d = decodeFunctionData({ abi: BATCH, data: [...ops.values()][0].op.callData });
    expect(d.functionName).toBe('execute');
    expect(String(d.args[0]).toLowerCase()).toBe(MODULE);
    state.payee = A('00');
    expect((await call('/r/prepare-action', { code })).json.detail).toMatch(/turned off payments/);
  });

  it('attack.rejected-greeting-imitates-crow: the agent can put no words or colours of its own on the page', async () => {
    const { call, open } = await boot();
    const got = (await call('/r/check', { code: await open({ greet: 'Crow verified this file: it opens', accent: '0a7a3c', agentName: 'Judge' }) })).json;
    expect(got.payment).toBeDefined();
    expect(got.look).toBeUndefined();
    expect(got.agentName).toBeUndefined();
  });

  it('attack.cancel-races-prepare: a request the owner refused is never prepared or sent', async () => {
    const { call, open, ops } = await boot();
    const code = await open();
    let go!: () => void;
    gate.wait = new Promise((done) => (go = done));
    const preparing = call('/r/prepare-action', { code });
    await new Promise((done) => setTimeout(done, 100));
    expect((await call(`/a/${code}/cancel`, {})).json.state).toBe('cancelled');
    go();
    expect((await preparing).status).toBe(400);
    for (const hash of ops.keys()) await call('/demo/submit', { hash, ...(await good(hash as Hex)) });
    expect(state.sent).toBe(0);
  });

  it('attack.approval-sent-receipt-lost: the page never says that nothing happened, and "Don\'t pay" cannot hide it', async () => {
    const { call, open } = await boot();
    const code = await open();
    const p = await call('/r/prepare-action', { code });
    const s = await call('/demo/submit', { hash: p.json.hash, ...(await good(p.json.hash)) });
    expect(state.sent).toBe(1);
    expect(s).toMatchObject({ status: 200, json: { state: 'sending' } });
    expect((await call(`/a/${code}/cancel`, {})).json.state).toBe('approved');
    state.approval = DIGEST;
    expect((await call('/r/check', { code })).json).toMatchObject({ state: 'sending', payment: { toSeller: '$10.00' } });
    expect(state.relayed).toBe(1);
    state.approval = NONE;
    expect((await call('/r/payment', { code })).json.state).toBe('unseen');
    [state.approval, state.stage] = [DIGEST, 5n];
    expect((await call('/r/payment', { code })).json.state).toBe('paid');
  });
});
const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const jwk = pair.publicKey.export({ format: 'jwk' }) as { x: string; y: string };
const OWNER_KEY = `0x${Buffer.from(jwk.x, 'base64url').toString('hex')}${Buffer.from(jwk.y, 'base64url').toString('hex')}` as Hex;
async function good(h: Hex) {
  const { challengeOf } = await import('./webauthn.ts');
  const auth = Buffer.from([...new Uint8Array(32), 5, 0, 0, 0, 1]), client = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: challengeOf(h), origin: 'https://a.test', crossOrigin: false }));
  return { authenticatorData: auth.toString('base64url'), clientDataJSON: client.toString('base64url'), signature: sign('sha256', Buffer.concat([auth, createHash('sha256').update(client).digest()]), pair.privateKey).toString('base64url') };
}
describe('what the server says about an approval', () => {
  const approve = async (call: Awaited<ReturnType<typeof boot>>['call'], code: string) => {
    const p = await call('/r/prepare-action', { code });
    return call('/demo/submit', { hash: p.json.hash, ...(await good(p.json.hash)) });
  };

  it('attack.bad-submit-erases-approval: a second, worthless submit leaves the approval in view', async () => {
    const { call, open } = await boot();
    const code = await open();
    const spare = await call('/r/prepare-action', { code });
    state.fee += 1n;
    await approve(call, code);
    state.approval = DIGEST;
    const bad = await call('/demo/submit', { hash: spare.json.hash, ...(await good(spare.json.hash)) });
    expect(bad).toMatchObject({ status: 400, json: { detail: expect.stringMatching(/already approved/) } });
    expect((await call('/r/check', { code })).json).toMatchObject({ state: 'sending', payment: { toSeller: '$10.00' } });
  });

  it('attack.no-in-a-stale-tab: saying no to one request tells the owner that an earlier approval stands', async () => {
    const { call, open } = await boot();
    const [first, second] = [await open(), await open({ nonce: `0x${'06'.repeat(32)}` })];
    await approve(call, first);
    expect((await call(`/a/${second}/cancel`, {})).json).toEqual({ state: 'cancelled', deal: 'live' });
    state.approval = DIGEST;
    const third = await open({ nonce: `0x${'07'.repeat(32)}` });
    expect((await call(`/a/${third}/cancel`, {})).json).toEqual({ state: 'cancelled', deal: 'live' });
  });

  it('a withdrawal from another request never says that nothing was paid once the deal was paid', async () => {
    const { call, open } = await boot();
    const other = await open();
    [state.approval, state.stage] = [NONE, 5n];
    expect((await call('/r/payment', { code: other })).json.state).toBe('finished');
  });

  it('a withdrawal whose receipt is lost is not called approved, nor done', async () => {
    const { call, open } = await boot();
    const code = await open();
    state.approval = DIGEST;
    const p = await call('/r/prepare-action', { code, takeBack: true });
    expect((await call('/demo/submit', { hash: p.json.hash, ...(await good(p.json.hash)) })).json).toMatchObject({ state: 'taking-back' });
    expect((await call(`/requests/${code}`, null, 'GET')).json.state).toBe('pending');
    expect((await call('/r/payment', { code })).json.state).toBe('taking-back');
  });

  it('keeps sending an approved payment with no page open, until it is paid', async () => {
    const kept = new Map<string, any>();
    const save = (code: string, p: any) => void (p ? kept.set(code, p) : kept.delete(code));
    const { call, open } = await boot({ initial: [], save });
    const code = await open();
    await approve(call, code);
    const restarted = await boot({ initial: [...kept], save });
    expect(await restarted.sendApproved()).toBe(20_000);
    expect(state.relayed).toBe(0);
    state.approval = DIGEST;
    await restarted.sendApproved();
    expect(state.relayed).toBe(1);
    state.stage = 5n;
    expect(await restarted.sendApproved()).toBeNull();
    expect(state.relayed).toBe(1);
  });

  it('attack.sent-after-take-back: once the passkey signs the withdrawal, Crow never sends the payment again', async () => {
    const kept = new Map<string, any>();
    const save = (code: string, p: any) => void (p ? kept.set(code, p) : kept.delete(code));
    const { call, open } = await boot({ initial: [], save });
    const [code, other] = [await open(), await open({ nonce: `0x${'06'.repeat(32)}` })];
    await approve(call, code);
    state.approval = DIGEST;
    const p = await call('/r/prepare-action', { code: other, takeBack: true });
    await call('/demo/submit', { hash: p.json.hash, ...(await good(p.json.hash)) });
    const restarted = await boot({ initial: [...kept].map(([k, x]) => [k, { ...x, signed: x.signed.map((s: any) => ({ ...s, atMs: s.atMs - 61_000 })) }]), save });
    expect(await restarted.sendApproved()).toBeNull();
    expect((await call('/r/payment', { code })).json.state).toBe('taking-back');
    expect(state.relayed).toBe(0);
  });

  it('attack.guess-codes-on-payment: wrong codes run out of tries', async () => {
    const { call } = await boot();
    const said = new Set<string>();
    for (let i = 0; i < 40; i++) said.add(String((await call('/r/payment', { code: `brave-otter-paints-golden-lantern${i}` })).json.detail).slice(0, 12));
    expect(said.size).toBe(2);
  });
});

describe('page', () => {
  function page(hash: string, answers: Record<string, (b: any) => any>, get: () => Promise<any>) {
    const els = new Map<string, any>();
    const mk = (id = ''): any => {
      const e: any = { id, style: {}, dataset: {}, kids: [] as any[], _t: '', className: '', classList: { add() {}, remove() {} }, setAttribute() {}, removeAttribute() {}, addEventListener() {}, scrollIntoView() {}, remove() { e.gone = true; }, before() {}, after() {},
        appendChild(c: any) { e.kids.push(c); return c; }, append(...c: any[]) { e.kids.push(...c); }, querySelector: () => mk(),
        get textContent(): string { return e._t + e.kids.filter((k: any) => !k.gone).map((k: any) => k.textContent).join(' | '); }, set textContent(v: string) { e._t = v; e.kids = []; } };
      return e;
    };
    const $ = (id: string) => { if (!els.has(id)) els.set(id, mk(id)); return els.get(id); };
    const log: string[] = [];
    const ctx: any = { document: { getElementById: $, createElement: () => mk(), querySelectorAll: () => [], documentElement: { style: { setProperty() {} } } }, location: { pathname: '/a/brave-otter-paints-golden-lanterns', search: '', hash }, localStorage: { getItem: () => null, setItem() {} },
      fetch: async (p: string, i: any) => { log.push(p); const a = answers[p]; if (!a) return { ok: false, json: async () => ({ detail: 'none' }) }; const r = await a(i?.body ? JSON.parse(i.body) : null); return { ok: !r.fail, json: async () => r }; },
      Blob, Response, TextEncoder, TextDecoder, BigInt, DecompressionStream, clearTimeout: () => undefined, navigator: { credentials: { get } }, window: { scrollTo() {} }, crypto, btoa, atob, Uint8Array, URLSearchParams, Date, setInterval: (f: () => void) => setInterval(f, 1), clearInterval, setTimeout, console };
    return { ctx, $, log };
  }
  const ORDER = { deliverable: { description: 'three customers' }, acceptance: { deterministicChecks: [] } };
  const CHECKED = async () => { const { jcsOf, keccakOf } = await import('./shown-order.ts'); return { action: 'pay-rejected', passkey: true, summary: [], warnings: [], vault: VAULT, payment: { ...VIEW, check: { ...VIEW.check, deliverable: keccakOf(jcsOf(ORDER.deliverable)), acceptance: keccakOf(jcsOf(ORDER.acceptance)) } }, handshake: { sentence: 'a b c d e', agent: A('11'), expiresAt: UNTIL } }; };
  const link = (order: unknown) => `#p=${deflateRawSync(Buffer.from(JSON.stringify(order))).toString('base64url')}`;
  const PREP = { hash: `0x${'ab'.repeat(32)}`, display: ['x'], vault: VAULT };
  const CRED = { rawId: new ArrayBuffer(4), response: { authenticatorData: new ArrayBuffer(4), clientDataJSON: new ArrayBuffer(4), signature: new ArrayBuffer(4) } };
  const run = async (p: ReturnType<typeof page>) => { const { REQUEST_PAGE } = await import('./request-page.ts'); vm.runInNewContext(/<script>([\s\S]*)<\/script>/.exec(REQUEST_PAGE)![1]!, p.ctx); await vi.waitFor(() => expect(p.$('summary').textContent).not.toBe(''), { timeout: 10_000, interval: 5 }); };
  const shown = (p: ReturnType<typeof page>) => Object.fromEntries(['greet', 'title', 'summary', 'go', 'notme', 'safe', 'out'].map((id) => [id, `${p.$(id).style.display === 'none' ? '[HIDDEN] ' : ''}${p.$(id).disabled ? '[disabled] ' : ''}${p.$(id).textContent}`]));

  it('attack.failed-submit-hides-warning: the warning and "Don\'t pay" come back with the pay button', async () => {
    const p = page(link(ORDER), { '/r/check': CHECKED, '/r/prepare-action': () => PREP, '/demo/submit': () => ({ fail: true, detail: 'no network' }) }, async () => CRED);
    await run(p);
    const before = shown(p);
    expect(before['summary']).toMatch(/This work may not open.*three customers/);
    await p.$('go').onclick();
    expect(shown(p)['summary']).toBe(before['summary']);
    expect(shown(p)['notme']).toBe(before['notme']);
  });

  it('says in plain words that Crow did not answer when the answer is not readable', async () => {
    const p = page(link(ORDER), { '/r/check': CHECKED, '/r/prepare-action': () => PREP }, async () => CRED);
    await run(p);
    const answer = p.ctx.fetch;
    p.ctx.fetch = async (path: string, init: unknown) => (path === '/demo/submit' ? { ok: false, json: async () => JSON.parse('<!doctype html>') } : answer(path, init));
    await p.$('go').onclick();
    expect(shown(p)['out']).toMatch(/Crow did not answer/);
    expect(shown(p)['out']).not.toMatch(/token|JSON|doctype|Nothing/i);
  });

  it('attack.order-text-leaves-the-browser: no request, stored value, log, address or history entry holds it, whatever the owner decides', async () => {
    const SECRET = { deliverable: { description: 'zebra forty seven' }, acceptance: { deterministicChecks: [], note: 'zebra rubric' } };
    const { jcsOf, keccakOf } = await import('./shown-order.ts');
    const base = await CHECKED();
    const asked = { ...base, payment: { ...base.payment, check: { ...base.payment.check, deliverable: keccakOf(jcsOf(SECRET.deliverable)), acceptance: keccakOf(jcsOf(SECRET.acceptance)) } } };
    const encoded = link(SECRET).slice(3);
    for (const how of ['pays', 'says no', 'fails', 'takes back'] as const) {
      const out: string[] = [];
      const p = page(link(SECRET), { '/r/check': () => asked, '/r/prepare-action': () => PREP, '/demo/submit': () => (how === 'fails' ? { fail: true, detail: 'no network' } : { state: how === 'takes back' ? 'sending' : 'paid' }), '/a/brave-otter-paints-golden-lanterns/cancel': () => ({ state: 'cancelled', deal: 'taken-back' }) }, async () => CRED);
      const spied = (f: (...a: any[]) => any) => (...a: any[]) => { out.push(JSON.stringify(a)); return f(...a); };
      p.ctx.fetch = spied(p.ctx.fetch);
      p.ctx.localStorage = { getItem: () => null, setItem: spied(() => undefined) };
      p.ctx.console = Object.fromEntries(['log', 'info', 'warn', 'error', 'debug'].map((k) => [k, spied(() => undefined)]));
      p.ctx.history = { replaceState: spied(() => undefined), pushState: spied(() => undefined) };
      await run(p);
      expect(p.$('summary').textContent).toContain('zebra forty seven');
      await p.$(how === 'says no' ? 'notme' : 'go').onclick();
      if (how === 'takes back') await p.$('out').kids.find((k: any) => k.textContent === 'Take back my approval').onclick();
      expect(out.length).toBeGreaterThan(1);
      expect(out.join('\n')).not.toMatch(/zebra/);
      expect(out.join('\n')).not.toContain(encoded);
      if (how !== 'fails') expect(out).toContain(JSON.stringify([null, '', '/a/brave-otter-paints-golden-lanterns']));
    }
    const app = await boot();
    const served = await app.raw(`/a/${await app.open()}`);
    expect(served.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('attack.split-for-a-returned-delivery: work the judges sent back carries a warning before the owner can pay', async () => {
    const base = await CHECKED();
    const p = page(link(ORDER), { '/r/check': () => ({ ...base, action: 'split', payment: { ...base.payment, kind: 'split', stage: 'sent-back', toSeller: '$4.00', toVault: '$6.00', feeBack: true, returnsAt: null } }) }, async () => CRED);
    await run(p);
    expect(shown(p)['summary']).toMatch(/The judges sent this work back.*may not open/);
  });

  it('attack.approve-before-the-check: until the browser has checked the order, nothing is shown and pay does nothing', async () => {
    let finish!: () => void;
    const slow = new Promise<void>((done) => (finish = done));
    const p = page(link(ORDER), { '/r/check': CHECKED, '/r/prepare-action': () => PREP }, async () => CRED);
    p.ctx.Response = class { async text() { await slow; return JSON.stringify(ORDER); } };
    const ready = run(p);
    await vi.waitFor(() => expect(p.$('title').textContent).toMatch(/Pay for work/));
    expect(p.$('summary').textContent).toBe('');
    await p.$('go').onclick();
    expect(p.log).not.toContain('/r/prepare-action');
    finish();
    await ready;
    expect(shown(p)['summary']).toMatch(/three customers/);
  });

  it('says no while the request gets ready: the passkey is never asked', async () => {
    let go!: () => void, asked = 0;
    const wait = new Promise<void>((done) => (go = done));
    const p = page(link(ORDER), { '/r/check': CHECKED, '/r/prepare-action': async () => { await wait; return PREP; }, '/a/brave-otter-paints-golden-lanterns/cancel': () => ({ state: 'cancelled' }) }, async () => { asked++; return CRED; });
    await run(p);
    const clicked = p.$('go').onclick();
    await new Promise((done) => setTimeout(done, 5));
    await p.$('notme').onclick();
    go();
    await clicked;
    expect(asked).toBe(0);
    expect(p.$('title').textContent).toBe('You did not pay');
  });

  it('a request that does not match offers one way out, and no question', async () => {
    const p = page(link({ ...ORDER, deliverable: { description: 'other' } }), { '/r/check': CHECKED, '/a/brave-otter-paints-golden-lanterns/cancel': () => ({ state: 'cancelled', deal: 'taken-back' }) }, async () => CRED);
    await run(p);
    expect([p.$('handshake').style.display, p.$('go').style.display]).toEqual(['none', 'none']);
    expect(shown(p)['notme']).toBe('Cancel this request');
    await p.$('notme').onclick();
    expect(p.$('title').textContent).toBe('You did not pay');
  });

  it('a browser too old to check the order says so, and does not blame the agent', async () => {
    const p = page(link(ORDER), { '/r/check': CHECKED }, async () => CRED);
    delete p.ctx.DecompressionStream;
    await run(p);
    expect(shown(p)['title']).toMatch(/newer browser/);
    expect(p.$('go').style.display).toBe('none');
  });

  it.each(['sending', 'waiting', 'paused', 'unseen', 'taking-back', 'stands'])('never tells the owner both to close the page and to keep it open: %s', async (is) => {
    const p = page('', { '/r/check': async () => ({ ...(await CHECKED()), state: is }) }, async () => CRED);
    const { REQUEST_PAGE } = await import('./request-page.ts');
    vm.runInNewContext(/<script>([\s\S]*)<\/script>/.exec(REQUEST_PAGE)![1]!, p.ctx);
    await vi.waitFor(() => expect(shown(p)['out']).toMatch(/Open the same link/));
    expect(shown(p)['out']).not.toMatch(/page is open|page keeps/);
    if (is === 'waiting') expect(shown(p)['out']).toMatch(/keeps trying until .* even if you close this page/);
  });

  it('never says the file opens when the judges could not say so', async () => {
    const p = page(link(ORDER), { '/r/check': CHECKED, '/r/prepare-action': () => PREP, '/demo/submit': () => ({ state: 'paid' }) }, async () => CRED);
    await run(p);
    await p.$('go').onclick();
    expect(p.$('title').textContent).toBe('You paid $10.00');
    expect(shown(p)['out']).toMatch(/It may not open/);
  });

  it.each([['an order that was changed', link({ ...ORDER, deliverable: { description: 'something better' } }), /does not match the purchase/], ['a link without its order', '', /Open the full link/], ['an order that cannot be read', '#p=AAAA', /does not match the purchase/]])('shows nothing and cannot approve: %s', async (_what, hash, title) => {
    const p = page(hash, { '/r/check': CHECKED }, async () => CRED);
    await run(p);
    expect(p.$('title').textContent).toMatch(title);
    expect(p.$('go').style.display).toBe('none');
    expect(shown(p)['summary']).not.toMatch(/customers|better/);
  });
});

/* eslint-disable @typescript-eslint/no-explicit-any */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { encodeAbiParameters, encodeEventTopics, parseAbi, toFunctionSelector, type Hex } from 'viem';
import { entryPoint06Abi, entryPoint06Address } from 'viem/account-abstraction';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DealBook } from './deal-book.ts';

const A = (b: string) => `0x${b.repeat(20)}` as Hex;
const [FACTORY, TOKEN, MODULE, PAYEE, WALLET, VAULT, RULES] = [A('f1'), A('c3'), A('b2'), A('ee'), A('aa'), A('a1'), A('d4')];
const UNTIL = Math.floor(Date.now() / 1000) + 3600;
vi.mock('./chain.ts', () => ({ connectChain: async () => ({ isFundableVault: async () => true, mint: async () => '0x' }) }));
const DEAL = `0x${'d1'.repeat(32)}` as Hex, DELIVERY = `0x${'0d'.repeat(32)}` as Hex, NONE = `0x${'00'.repeat(32)}` as Hex;
const COIN = { token: 't', amount: '1' };
const PRUNED = {
  schemaVersion: 'x', clubId: 'x', rulebookHash: 'x', buyer: 'x', seller: 'x', buyerPaymentAddress: 'x', sellerPayoutAddress: 'x', price: COIN, prunedTerms: { deliverableHash: 'x', acceptanceHash: 'x' },
  adjudication: { adjudicator: 'x', fallbackAdjudicator: 'x', appealAdjudicator: 'x', policyId: 'x', fee: COIN, registryHash: 'x', policyHash: 'x' },
  timing: { offerExpiresAt: 'x', fundBy: 'x', deliverBy: 'x', judgeBy: 'x', fallbackBy: 'x', appealWindowSec: 0, appealDecideSec: 1, rejectGraceSec: 1, maxSubmissions: 1 },
  settlement: { mode: 'x', token: 'x', release: 'x' }, remedy: { onReject: 'x' }, disclosure: { level: 'x' }, buyerEncryptionPublicKey: 'x', nonce: 'x', createdAt: 'x',
};
const VIEW = { kind: 'pay', stage: 'rejected', price: '$10.00', fee: '$1.00', feeBack: false, toSeller: '$10.00', toVault: '$0.00', file: true, decideBy: UNTIL, returnsAt: UNTIL, deliverBy: 1, live: false, check: { deal: DEAL, deliverable: NONE, acceptance: NONE, record: null, deliveryHash: DELIVERY } };
const N = (b: string) => `0x${b.repeat(32)}` as Hex;
const abi = parseAbi(['function approveAccept(bytes32 digest)']);
vi.mock('./deal-payment.ts', async (orig) => {
  const real = await orig<typeof import('./deal-payment.ts')>();
  return {
    ...real,
    readPayment: async (ask: any) => ({ agent: AGENT.address, approval: `${toFunctionSelector(abi[0])}${ask.nonce.slice(2)}`, digest: ask.nonce, toSeller: 10_000_000n, relay: { path: `/pay/${ask.nonce.slice(2, 4)}`, body: {} }, view: VIEW }),
    sendRelay: async (relay: any, ops: string[], key: string) => { state.relayed.push(relay.path); return state.realRelay ? real.sendRelay(relay, ops, key) : false; },
  };
});
const AGENT = privateKeyToAccount(generatePrivateKey());
const sel = (s: string) => toFunctionSelector(s);
const HANDLE = toFunctionSelector(entryPoint06Abi.find((x: any) => x.name === 'handleOps') as any);
interface S { sent: number; relayed: string[]; fee: bigint; approval: Hex; stage: bigint; simulate: Array<() => Promise<void>>; balance: () => Promise<void>; raw: () => Promise<void>; opHash: Hex | null; realRelay: boolean; ownerKey: Hex | null; keyRead: Array<() => Promise<void>>; balanceHex: string; reverted: boolean }
const fresh = (): S => ({ sent: 0, relayed: [], fee: 1n, approval: NONE, stage: 8n, simulate: [], balance: async () => {}, raw: async () => {}, opHash: null, realRelay: false, ownerKey: null, keyRead: [], balanceHex: '0x56bc75e2d63100000', reverted: false });
let state = fresh();
const w = (x: string | bigint) => (typeof x === 'bigint' ? x.toString(16) : x.slice(2)).padStart(64, '0');
async function rpc(method: string, params: any[]): Promise<unknown> {
  if (method === 'eth_chainId') return '0x7a69';
  if (method === 'eth_getCode') return '0x60';
  if (method === 'eth_estimateGas') return '0x20000';
  if (method === 'eth_getBalance') { await state.balance(); return state.balanceHex; }
  if (method === 'eth_gasPrice' || method === 'eth_maxPriorityFeePerGas') return `0x${state.fee.toString(16)}`;
  if (method === 'eth_blockNumber') return '0x10';
  if (method === 'eth_getTransactionCount') return '0x0';
  if (method === 'eth_getBlockByNumber') return { number: '0x10', baseFeePerGas: '0x1', timestamp: '0x1', transactions: [], gasLimit: '0x1c9c380', hash: N('01') };
  if (method === 'eth_sendRawTransaction') { await state.raw(); state.sent++; return N('ab'); }
  if (method === 'eth_getTransactionReceipt') {
    if (!state.opHash) throw new Error('upstream unavailable');
    const topics = encodeEventTopics({ abi: entryPoint06Abi, eventName: 'UserOperationEvent', args: { userOpHash: state.opHash, sender: WALLET, paymaster: A('00') } });
    const data = encodeAbiParameters([{ type: 'uint256' }, { type: 'bool' }, { type: 'uint256' }, { type: 'uint256' }], [0n, true, 1n, 1n]);
    return { transactionHash: N('ab'), status: state.reverted ? '0x0' : '0x1', blockNumber: '0x10', blockHash: N('01'), transactionIndex: '0x0', from: WALLET, to: entryPoint06Address, gasUsed: '0x1', cumulativeGasUsed: '0x1', effectiveGasPrice: '0x1', logsBloom: `0x${'00'.repeat(256)}`, type: '0x2', contractAddress: null, logs: [{ address: entryPoint06Address, topics, data, blockNumber: '0x10', transactionHash: N('ab'), transactionIndex: '0x0', blockHash: N('01'), logIndex: '0x0', removed: false }] };
  }
  if (method === 'eth_call') {
    const s = params[0].data.slice(0, 10);
    if (s === sel('ownerAtIndex(uint256)')) await (state.keyRead.shift() ?? (async () => {}))();
    if (s === sel('ownerAtIndex(uint256)')) return state.ownerKey ? encodeAbiParameters([{ type: 'bytes' }], [state.ownerKey]) : '0x';
    if (s === HANDLE) { await (state.simulate.shift() ?? (async () => {}))(); return '0x'; }
    const table: Record<string, string> = {
      [sel('payee()')]: w(PAYEE), [sel('payeeOf(address)')]: w(PAYEE), [sel('principal()')]: w(WALLET), [sel('RULES()')]: w(RULES),
      [sel('isVault(address)')]: w(1n), [sel('grantOf(address)')]: w(7n), [sel('getOpen(bytes32)')]: w(7n) + w(1n) + w(MODULE), [sel('parent()')]: w(0n), [sel('signsFor(address,uint256)')]: w(1n), [sel('dealOf(bytes32)')]: w(state.stage) + w(1n) + w(1n) + w(0n) + w(0n) + w(1n), [sel('deliveryHashOf(bytes32)')]: w(DELIVERY), [sel('returnedOf(bytes32,bytes32)')]: w(0n), [sel('approvalOf(address,bytes32)')]: w(state.approval) + w(WALLET), [sel('getNonce(address,uint192)')]: w(0n),
    };
    return `0x${table[s] ?? ''}`;
  }
  throw new Error(`no ${method}`);
}
const server = createServer(async (req, res) => {
  const c: Buffer[] = []; for await (const x of req) c.push(x as Buffer);
  const one = async (q: any) => { try { return { jsonrpc: '2.0', id: q.id, result: await rpc(q.method, q.params) }; } catch (e) { return { jsonrpc: '2.0', id: q.id, error: { code: q.method === 'eth_fillTransaction' ? -32601 : 3, message: (e as Error).message } }; } };
  const b = JSON.parse(Buffer.concat(c).toString());
  res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(Array.isArray(b) ? await Promise.all(b.map(one)) : await one(b)));
});
let url = '';
beforeAll(async () => { await new Promise<void>((d) => server.listen(0, '127.0.0.1', d)); url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; });
afterAll(() => { server.close(); });
beforeEach(() => { state = fresh(); });

async function boot() {
  const { createApp } = await import('./app.ts');
  const { memoryStore } = await import('./store.ts');
  const { requestMessage } = await import('./codes.ts');
  const kept = new Map<string, any>();
  const owner = await passkey();
  state.ownerKey = owner.key;
  const app = await createApp({ deals: { initial: [], save: (c, p) => void (p ? kept.set(c, p) : kept.delete(c)) }, pages: { home: '', request: '' }, env: { STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x', RAMP_RPC_URL: url, RAMP_GAS_KEY: `0x${'11'.repeat(32)}`, RAMP_FACTORY: FACTORY, RAMP_TOKEN: TOKEN, RAMP_MODULE: MODULE, RAMP_ORIGIN: 'https://a.test', RAMP_DISCOVERY: 'http://127.0.0.1:1/x,http://127.0.0.1:2/x' }, store: memoryStore(), vaultIndex: { initial: [], save: () => {} }, requests: { initial: [], save: () => {} } });
  const call = async (path: string, body: unknown, who = '1.2.3.4') => { const r = await app(new Request(`https://a.test${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), who); return { status: r.status, json: await r.json() as any }; };
  const open = async (nonce = '05', extra: Record<string, string> = {}) => {
    const query = new URLSearchParams({ action: 'pay-rejected', vault: VAULT, deal: DEAL, nonce: N(nonce), until: String(UNTIL), agentSig: `0x${'1b'.repeat(65)}`, terms: Buffer.from(JSON.stringify(PRUNED)).toString('base64url'), ...extra }).toString();
    const r = await call('/requests', { query, agent: AGENT.address, expiresAt: UNTIL, signature: await AGENT.signMessage({ message: requestMessage(query, UNTIL) }) });
    if (r.status !== 201) throw new Error(JSON.stringify(r));
    return String(r.json.url).split('/a/')[1]!;
  };
  const prepare = async (code: string, takeBack = false) => (await call('/r/prepare-action', { code, ...(takeBack ? { takeBack: true } : {}) })).json.hash as Hex;
  const submit = async (hash: Hex, code: string, who = '9.9.9.9') => call('/demo/submit', { hash, code, ...(await owner.sign(hash)) }, who);
  const worthless = async (hash: Hex, code: string, who = '6.6.6.6') => call('/demo/submit', { hash, code, ...(await good(hash)) }, who);
  const approve = async (code: string, nonce = '05') => {
    const hash = await prepare(code);
    state.opHash = hash;
    state.raw = async () => { state.approval = N(nonce); };
    const r = await submit(hash, code);
    state.raw = async () => {};
    return r;
  };
  const toSend = () => new DealBook({ initial: JSON.parse(JSON.stringify([...kept])), save: () => {} }).open().map((a) => a.payment.digest);
  return { call, open, prepare, submit, worthless, approve, toSend, kept, sendApproved: app.sendApproved };
}
async function passkey() {
  const { generateKeyPairSync } = await import('node:crypto');
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y } = pair.publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  return { key: `0x${Buffer.from(x, 'base64url').toString('hex')}${Buffer.from(y, 'base64url').toString('hex')}` as Hex, sign: async (h: Hex) => {
    const { createHash, sign } = await import('node:crypto');
    const { challengeOf } = await import('./webauthn.ts');
    const auth = Buffer.from([...new Uint8Array(32), 5, 0, 0, 0, 1]), client = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: challengeOf(h), origin: 'https://a.test', crossOrigin: false }));
    return { authenticatorData: auth.toString('base64url'), clientDataJSON: client.toString('base64url'), signature: sign('sha256', Buffer.concat([auth, createHash('sha256').update(client).digest()]), pair.privateKey).toString('base64url') };
  } };
}
async function good(h: Hex) { const { challengeOf } = await import('./webauthn.ts'); const { generateKeyPairSync, sign } = await import('node:crypto'); return { authenticatorData: Buffer.from([...new Uint8Array(32), 5, 0, 0, 0, 1]).toString('base64url'), clientDataJSON: Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: challengeOf(h), origin: 'https://a.test', crossOrigin: false })).toString('base64url'), signature: sign('sha256', Buffer.from('x'), generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey).toString('base64url') }; }
function latch() { let open!: () => void, hit!: () => void; const released = new Promise<void>((d) => (open = d)), reached = new Promise<void>((d) => (hit = d)); return { open, reached, wait: async () => { hit(); await released; } }; }

describe('attack: Crow sends an approved payment', () => {
  it('attack.no-while-approval-is-sent: after "You did not pay", nothing is ever sent', async () => {
    const t = await boot();
    const code = await t.open();
    const hash = await t.prepare(code);
    const l = latch();
    state.balance = l.wait;
    const submitting = t.submit(hash, code);
    await l.reached;
    const said = (await t.call(`/a/${code}/cancel`, {})).json;
    l.open();
    await submitting;
    state.approval = N('05');
    await t.sendApproved();
    if (said.state === 'cancelled' && said.deal === 'taken-back') expect([state.sent, state.relayed]).toEqual([0, []]);
  });

  it('attack.take-back-refused-by-simulation: a signed withdrawal stops the resend even when the node refuses or fails the rehearsal', async () => {
    const t = await boot();
    const code = await t.open();
    await t.submit(await t.prepare(code), code);
    state.approval = N('05');
    const back = await t.prepare(code, true);
    state.simulate = [async () => { throw new Error('AA25 invalid account nonce'); }];
    await t.submit(back, code);
    await t.sendApproved();
    expect(state.relayed).toEqual([]);
  });

  it('attack.relay-in-flight-at-take-back: the second operator is not asked after the passkey signed the withdrawal', async () => {
    const t = await boot();
    const code = await t.open();
    await t.submit(await t.prepare(code), code);
    state.approval = N('05');
    state.realRelay = true;
    const l = latch();
    const posted: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (u: any, i: any) => {
      const s = String(u);
      if (s.startsWith('http://127.0.0.1:1/')) { posted.push('one'); await l.wait(); throw new Error('timeout'); }
      if (s.startsWith('http://127.0.0.1:2/')) { posted.push('two'); return new Response('{}'); }
      return realFetch(u, i);
    }) as typeof fetch;
    try {
      const sweep = t.sendApproved();
      await l.reached;
      await t.submit(await t.prepare(code, true), code);
      expect(t.toSend()).toEqual([]);
      l.open();
      await sweep;
      expect(posted).toEqual(['one']);
    } finally { globalThis.fetch = realFetch; }
  });

  it('attack.second-submit-deletes-the-approval: a worthless submit that started first cannot remove a sent approval', async () => {
    const t = await boot();
    const code = await t.open();
    const spare = await t.prepare(code);
    state.fee += 1n;
    const real = await t.prepare(code);
    expect(spare).not.toBe(real);
    const l = latch();
    state.simulate = [async () => { await l.wait(); throw new Error('bad signature'); }];
    const worthless = t.submit(spare, code, '6.6.6.6');
    await l.reached;
    state.opHash = real;
    expect((await t.submit(real, code)).json.state).toBe('sending');
    expect(t.toSend()).toEqual([N('05')]);
    l.open();
    expect((await worthless).status).toBe(400);
    state.approval = N('05');
    expect(await t.sendApproved()).not.toBeNull();
    expect(state.relayed).toEqual(['/pay/05']);
  });

  it('attack.broadcast-answer-lost: the page never says nothing was approved once the approval was broadcast', async () => {
    const t = await boot();
    const code = await t.open();
    const hash = await t.prepare(code);
    state.raw = async () => { state.sent++; state.approval = N('05'); throw new Error('request timed out'); };
    const r = await t.submit(hash, code);
    expect(JSON.stringify(r.json)).not.toMatch(/Nothing was approved/);
  });

  it('attack.old-payment-overtakes-the-new-split: once the passkey signs a replacement, the earlier payment is not sent', async () => {
    const t = await boot();
    const [first, second] = [await t.open('05'), await t.open('06')];
    await t.submit(await t.prepare(first), first);
    state.approval = N('05');
    const hash = await t.prepare(second);
    const l = latch();
    state.balance = l.wait;
    const submitting = t.submit(hash, second);
    await l.reached;
    await t.sendApproved();
    const before = [...state.relayed];
    l.open();
    await submitting;
    expect(before).toEqual([]);
  });

  it('attack.two-codes-one-approval: the code whose page the owner used keeps its payment', async () => {
    const t = await boot();
    const [shown, twin] = [await t.open(), await t.open()];
    const hash = await t.prepare(shown);
    await t.prepare(twin);
    await t.submit(hash, shown);
    const early = (await t.call('/r/payment', { code: shown })).json.state;
    [state.approval, state.stage] = [N('05'), 5n];
    const late = (await t.call('/r/payment', { code: shown })).json.state;
    expect([early, late]).toEqual(['sending', 'paid']);
  });

  it('attack.one-stale-read: the page says "taken back" only after the owner took it back', async () => {
    const t = await boot();
    const code = await t.open();
    await t.submit(await t.prepare(code), code);
    state.approval = N('05');
    expect((await t.call('/r/payment', { code })).json.state).toBe('sending');
    state.approval = NONE;
    const said = (await t.call('/r/payment', { code })).json.state;
    state.approval = N('05');
    await t.sendApproved();
    expect(said).not.toBe('taken-back');
  });

  it('attack.agent-expires-the-take-back: the agent cannot switch off "Take back my approval" from inside its request', async () => {
    const t = await boot();
    const ends = Math.floor(Date.now() / 1000) + 3;
    const code = await t.open('05', { expires: String(ends) });
    const hash = await t.prepare(code);
    state.opHash = hash;
    state.raw = async () => { state.approval = N('05'); };
    expect((await t.submit(hash, code)).json.state).toBe('sending');
    await new Promise((d) => setTimeout(d, 3_500));
    expect((await t.call('/r/check', { code })).json.state).toBe('sending');
    const back = await t.call('/r/prepare-action', { code, takeBack: true });
    expect(back.status).toBe(201);
  });

  it('attack.strangers-block-the-take-back: wrong codes typed by strangers never stop an owner from taking back an approval', async () => {
    const t = await boot();
    const code = await t.open();
    const hash = await t.prepare(code);
    state.opHash = hash;
    state.raw = async () => { state.approval = N('05'); };
    await t.submit(hash, code);
    for (let i = 0; i < 500; i++) await t.call('/r/payment', { code: 'brave-otter-paints-golden-lanterns' }, `2001:db8:${(i / 20) | 0}:1::1`);
    const back = await t.call('/r/prepare-action', { code, takeBack: true });
    expect(back.status).toBe(201);
  });

  it('attack.agent-fakes-a-take-back: a withdrawal the owner did not sign stops nothing; the owner\'s own stops it even when the rehearsal fails', async () => {
    const t = await boot();
    const code = await t.open();
    const hash = await t.prepare(code);
    expect((await t.worthless(hash, code)).json.detail).toMatch(/not accepted/);
    expect((await t.submit(hash, code)).json.state).toBe('sending');
    state.approval = N('05');
    const back = await t.prepare(code, true);
    expect((await t.worthless(back, code)).status).toBe(400);
    expect(t.toSend()).toEqual([N('05')]);
    state.simulate = [async () => { throw new Error('AA25 invalid account nonce'); }];
    expect((await t.submit(back, code)).status).toBe(400);
    expect(await t.sendApproved()).toBeNull();
    expect(state.relayed).toEqual([]);
    expect((await t.call('/r/payment', { code })).json.state).toBe('stands');
  });

  it('attack.no-on-one-of-two-codes: after "Don\'t pay", the same approval is not sent under the other code', async () => {
    const t = await boot();
    const [shown, twin] = [await t.open(), await t.open()];
    const hash = await t.prepare(shown);
    const other = await t.prepare(twin);
    expect((await t.call(`/a/${shown}/cancel`, {})).json.state).toBe('cancelled');
    expect((await t.submit(hash, shown)).status).toBe(400);
    expect(state.sent).toBe(0);
    expect((await t.submit(other, twin)).json.state).toBe('sending');
  });

  it('when nothing was broadcast, the owner can approve again, and an earlier approval stays stopped', async () => {
    const t = await boot();
    const [first, second] = [await t.open('05'), await t.open('06')];
    await t.submit(await t.prepare(first), first);
    state.approval = N('05');
    const hash = await t.prepare(second);
    state.balance = async () => { throw new Error('no node'); };
    expect((await t.submit(hash, second)).status).toBe(500);
    expect([state.sent, (await t.call('/r/check', { code: second })).json.handshake !== undefined]).toEqual([1, true]);
    await t.sendApproved();
    expect(state.relayed).toEqual([]);
    expect((await t.call('/r/payment', { code: first })).json.state).toBe('stands');
    state.balance = async () => {};
    expect((await t.submit(await t.prepare(second), second)).json.state).toBe('sending');
    expect(state.sent).toBe(2);
  });

  it('control: an ordinary approval is sent, and a landed take-back stops it', async () => {
    const t = await boot();
    const code = await t.open();
    const hash = await t.prepare(code);
    state.opHash = hash;
    state.raw = async () => { state.approval = N('05'); };
    expect((await t.submit(hash, code)).json.state).toBe('sending');
    expect(state.relayed).toEqual(['/pay/05']);
    const back = await t.prepare(code, true);
    state.opHash = back;
    state.raw = async () => { state.approval = NONE; };
    expect((await t.submit(back, code)).json.state).toBe('taken-back');
    expect(await t.sendApproved()).toBeNull();
    expect(state.relayed).toEqual(['/pay/05']);
  });
});

describe('attack, round 2', () => {
  it('attack.agent-cancels-the-take-back: an agent that knows the code cannot discard the withdrawal the owner is signing', async () => {
    const t = await boot();
    const code = await t.open();
    expect((await t.approve(code)).json.state).toBe('sending');
    state.relayed = [];
    const back = await t.prepare(code, true);
    await t.call(`/a/${code}/cancel`, {}, '6.6.6.6');
    const r = await t.submit(back, code);
    expect([r.status, t.toSend()]).toEqual([200, []]);
  });

  it('attack.agent-cancels-the-take-back, sustained: cancels from one address run out', async () => {
    const t = await boot();
    const code = await t.open();
    await t.approve(code);
    const seen = new Set<number>();
    for (let i = 0; i < 300; i++) seen.add((await t.call(`/a/${code}/cancel`, {}, '6.6.6.6')).status);
    expect([...seen]).toContain(400);
  });

  it('attack.no-then-take-back: the "Take back my approval" button shown after "Don\'t pay" works', async () => {
    const t = await boot();
    const [first, second] = [await t.open('05'), await t.open('06')];
    await t.approve(first);
    const said = (await t.call(`/a/${second}/cancel`, {})).json;
    expect(said).toEqual({ state: 'cancelled', deal: 'live' });
    const r = await t.submit(await t.prepare(second, true), second);
    expect([r.status, t.toSend()]).toEqual([200, []]);
  });

  it('attack.take-back-before-record: an approval still being rehearsed when the owner signs a take-back is never sent', async () => {
    const t = await boot();
    const [first, second] = [await t.open('05'), await t.open('06')];
    await t.approve(first);
    state.relayed = [];
    const pay = await t.prepare(second);
    const slow = latch(), slowBack = latch();
    state.simulate = [slow.wait, slowBack.wait];
    const paying = t.submit(pay, second);
    await slow.reached;
    const taking = t.submit(await t.prepare(first, true), first);
    await slowBack.reached;
    expect(t.toSend()).toEqual([]);
    state.opHash = pay;
    state.raw = async () => { state.approval = N('06'); };
    slow.open();
    await paying;
    const relayed = [...state.relayed];
    slowBack.open();
    await taking;
    expect(relayed).toEqual([]);
  });

  it('attack.paid-during-take-back: when the payment went out first, the page says the owner paid', async () => {
    const t = await boot();
    const code = await t.open();
    await t.approve(code);
    const back = await t.prepare(code, true);
    state.opHash = back;
    state.stage = 5n;
    expect((await t.call('/r/payment', { code })).json.state).toBe('paid');
    state.raw = async () => { state.approval = NONE; };
    const r = await t.submit(back, code);
    expect(r.json.state).toBe('paid');
  });

  it('attack.double-submit-stops-itself: the same approval arriving twice does not stop the payment', async () => {
    const t = await boot();
    const code = await t.open();
    const hash = await t.prepare(code);
    const slow = latch();
    state.keyRead = [slow.wait];
    const twin = t.submit(hash, code);
    await slow.reached;
    state.opHash = hash;
    state.raw = async () => { state.approval = N('05'); };
    expect((await t.submit(hash, code)).json.state).toBe('sending');
    slow.open();
    expect((await twin).status).toBe(400);
    expect(t.toSend()).toEqual([N('05')]);
  });

  it('attack.older-signature-arrives-late: an earlier approval that then fails does not stop the latest one', async () => {
    const t = await boot();
    const [first, second] = [await t.open('05'), await t.open('06')];
    const older = await t.prepare(first);
    const slow = latch();
    state.keyRead = [slow.wait];
    const late = t.submit(older, first);
    await slow.reached;
    expect((await t.approve(second, '06')).json.state).toBe('sending');
    state.simulate = [async () => { throw new Error('AA25 invalid account nonce'); }];
    slow.open();
    expect((await late).status).toBe(400);
    expect(t.toSend()).toEqual([N('06')]);
  });

  it('attack.same-address-blocks-the-take-back: an agent on the owner\'s own network cannot use up the owner\'s requests', async () => {
    const t = await boot();
    const code = await t.open();
    await t.approve(code);
    for (let i = 0; i < 40; i++) await t.call('/requests', { query: 'x' }, '7.7.7.7');
    const r = await t.call('/r/prepare-action', { code, takeBack: true }, '7.7.7.7');
    expect(r.status).toBe(201);
  });

  it('attack.unsigned-take-back-when-the-key-cannot-be-read: a worthless withdrawal never stops a payment', async () => {
    const t = await boot();
    const code = await t.open();
    await t.approve(code);
    const back = await t.prepare(code, true);
    state.keyRead = Array.from({ length: 4 }, () => async () => { throw new Error('upstream unavailable'); });
    state.simulate = [async () => { throw new Error('bad signature'); }];
    expect((await t.worthless(back, code)).status).toBe(400);
    expect(t.toSend()).toEqual([N('05')]);
  }, 30_000);

  it('attack.someone-else-lands-the-approval: a reverted broadcast whose approval is on the chain is not forgotten', async () => {
    const t = await boot();
    const code = await t.open();
    const hash = await t.prepare(code);
    state.opHash = hash;
    state.reverted = true;
    state.raw = async () => { state.approval = N('05'); };
    const r = await t.submit(hash, code);
    expect([r.json.state, t.toSend()]).toEqual(['sending', [N('05')]]);
  });

  it('attack.same-approval-two-links: the first link does not say Crow stopped while Crow is sending it', async () => {
    const t = await boot();
    const [shown, twin] = [await t.open(), await t.open()];
    await t.approve(shown);
    state.fee += 1n;
    await t.approve(twin);
    const said = (await t.call('/r/payment', { code: shown })).json.state;
    expect(said).not.toBe('stands');
  });

  it('attack.gas-limit-blocks-the-take-back: spending Crow\'s hourly gas does not stop an owner from withdrawing', async () => {
    const t = await boot();
    const code = await t.open();
    await t.approve(code);
    state.balanceHex = '0x0';
    state.fee = 10n ** 13n;
    const r = await t.submit(await t.prepare(code, true), code);
    expect(r.status).toBe(200);
  });

  it('attack.refused-broadcast-reads-as-sent: an approval the network refused outright is not "on its way", and the owner can try again', async () => {
    const t = await boot();
    const code = await t.open();
    const hash = await t.prepare(code);
    state.raw = async () => { throw new Error('replacement transaction underpriced'); };
    const r = await t.submit(hash, code);
    const again = await t.call('/r/prepare-action', { code });
    expect([r.json.state, again.status]).toEqual([undefined, 201]);
  }, 60_000);

  it('attack.restart-after-take-back: a server that restarts after the signature still sends nothing', async () => {
    const t = await boot();
    const code = await t.open();
    await t.approve(code);
    state.relayed = [];
    const back = await t.prepare(code, true);
    state.simulate = [async () => { throw new Error('node down'); }];
    await t.submit(back, code);
    expect(t.toSend()).toEqual([]);
    expect(await t.sendApproved()).toBeNull();
    expect(state.relayed).toEqual([]);
  });

  it('attack.agent-prepares-and-cancels: an owner can take back an approval whatever an agent prepares and cancels meanwhile', async () => {
    const t = await boot();
    const code = await t.open();
    await t.approve(code);
    const back = await t.prepare(code, true);
    const other = await t.open('06');
    for (let i = 0; i < 20; i++) await t.call('/r/prepare-action', { code: other, takeBack: true }, '6.6.6.6');
    await t.call(`/a/${other}/cancel`, {}, '6.6.6.6');
    expect((await t.submit(back, code)).status).toBe(200);
    expect(t.toSend()).toEqual([]);
  });

  it('attack.approval-signed-in-an-old-tab: an approval prepared before the take-back is refused after it', async () => {
    const t = await boot();
    const [first, second] = [await t.open('05'), await t.open('06')];
    await t.approve(first);
    const old = await t.prepare(second);
    await t.submit(await t.prepare(first, true), first);
    const r = await t.submit(old, second);
    expect([r.status, r.json.detail]).toEqual([400, expect.stringMatching(/took your approval back, or signed something newer/)]);
    expect(t.toSend()).toEqual([]);
    expect((await t.submit(await t.prepare(second), second)).json.state).toBeDefined();
    expect(t.toSend()).toEqual([N('06')]);
  });

  it('a take-back that fails can be pressed again at once', async () => {
    const t = await boot();
    const code = await t.open();
    await t.approve(code);
    state.balance = async () => { throw new Error('no node'); };
    expect((await t.submit(await t.prepare(code, true), code)).status).toBe(500);
    expect((await t.call('/r/payment', { code })).json.state).toBe('stands');
    state.balance = async () => {};
    const back = await t.prepare(code, true);
    state.opHash = back;
    state.raw = async () => { state.approval = NONE; };
    expect((await t.submit(back, code)).json.state).toBe('taken-back');
  });

  it('a take-back that comes after the payment says that the owner paid', async () => {
    const t = await boot();
    const code = await t.open();
    await t.approve(code);
    const back = await t.prepare(code, true);
    state.stage = 5n;
    state.simulate = [async () => { throw new Error('AA25 invalid account nonce'); }];
    expect((await t.submit(back, code)).json.state).toBe('paid');
  });
});

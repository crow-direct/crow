import { createHash, createHmac, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { createPublicClient, createWalletClient, http, parseEther, type Address, type Hex } from 'viem';
import { generatePrivateKey, mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp, type Handler } from './app.ts';
import { challengeOf } from './webauthn.ts';
import { memoryStore } from './store.ts';
import { requestMessage } from './codes.ts';
import { PINNED_TOKEN } from './pins.ts';

const RPC = process.env['FORK_RPC_URL'] ?? 'http://127.0.0.1:8547';
const GAS_KEY = `0x${Buffer.from(mnemonicToAccount('test test test test test test test test test test test junk', { addressIndex: 5 }).getHdKey().privateKey!).toString('hex')}` as Hex;
const RELAYER = privateKeyToAccount(GAS_KEY).address;
const WHSEC = 'whsec_redteam';
const CONTRACTS = Object.fromEntries(['RAMP_FACTORY', 'RAMP_TOKEN', 'RAMP_MODULE', 'RAMP_ALLOW_LIST', 'RAMP_FACTORY_FROM_BLOCK'].flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : [])));
const TOKEN = (process.env['RAMP_TOKEN'] ?? PINNED_TOKEN) as Address;
const reader = createPublicClient({ transport: http(RPC) });
const forkReady = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }) }).then((r) => r.ok).catch(() => false);
const forked = describe.skipIf(!forkReady);
const rpc = (method: string, params: unknown[]) => fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }).then((r) => r.json());

const stripeCalls: Array<{ path: string; body: string }> = [];
let stripeFails = false;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith('https://api.stripe.com/')) {
    stripeCalls.push({ path: new URL(url).pathname, body: String(init?.body ?? '') });
    if (stripeFails) return new Response(JSON.stringify({ error: { code: 'charge_already_refunded', message: 'already refunded' } }), { status: 400 });
    return new Response(JSON.stringify({ id: `re_test_${stripeCalls.length}`, livemode: false }), { status: 200 });
  }
  return realFetch(input as RequestInfo, init);
}) as typeof fetch;

let app: Handler;
const call = async (method: string, path: string, body?: unknown, client = '198.51.100.7', headers: Record<string, string> = {}) => {
  const res = await app(new Request(`https://approve.crow.direct${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) }), client);
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
};

function passkey() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = Buffer.from(publicKey.export({ format: 'der', type: 'spki' })).toString('base64url');
  return { spki, assert: (hash: Hex, key: KeyObject = privateKey) => {
    const authenticatorData = new Uint8Array([...createHash('sha256').update('approve.crow.direct').digest(), 0x05, 0, 0, 0, 1]);
    const clientDataJSON = JSON.stringify({ type: 'webauthn.get', challenge: challengeOf(hash), origin: 'https://approve.crow.direct', crossOrigin: false });
    const data = new Uint8Array([...authenticatorData, ...createHash('sha256').update(clientDataJSON).digest()]);
    const signature = new Uint8Array(sign('sha256', data, { key, dsaEncoding: 'der' }));
    return { hash, authenticatorData: Buffer.from(authenticatorData).toString('base64url'), clientDataJSON: Buffer.from(clientDataJSON).toString('base64url'), signature: Buffer.from(signature).toString('base64url') };
  } };
}

function forged(hash: Hex) {
  const other = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return passkey().assert(hash, other.privateKey);
}

const webhook = (obj: Record<string, unknown>) => {
  const raw = JSON.stringify({ type: 'checkout.session.completed', livemode: false, data: { object: { livemode: false, payment_status: 'paid', currency: 'usd', ...obj } } });
  const t = Math.floor(Date.now() / 1000);
  return { raw, sig: `t=${t},v1=${createHmac('sha256', WHSEC).update(`${t}.${raw}`).digest('hex')}` };
};

async function setupVault(agent: Address, extra = '') {
  const pk = passkey();
  const prep = await call('POST', '/r/prepare', { publicKey: pk.spki, query: `agent=${agent}&total=100&perPurchase=10&perDay=20&days=30${extra}` });
  expect(prep.status, JSON.stringify(prep.json)).toBe(201);
  const done = await call('POST', '/demo/submit', pk.assert(prep.json['hash'] as Hex));
  expect(done.status, JSON.stringify(done.json)).toBe(200);
  return { pk, vault: done.json['vault'] as Address, grant: done.json['grantId'] as string };
}

beforeAll(async () => {
  if (!forkReady) return;
  await rpc('anvil_setBalance', [RELAYER, `0x${parseEther('0.045').toString(16)}`]);
  app = await createApp({
    env: { ...CONTRACTS, STRIPE_SECRET_KEY: 'sk_test_redteam', STRIPE_WEBHOOK_SECRET: WHSEC, RAMP_RPC_URL: RPC, RAMP_GAS_KEY: GAS_KEY, RAMP_ORIGIN: 'https://approve.crow.direct' },
    store: memoryStore(),
    vaultIndex: { initial: [], save: () => {} },
    requests: { initial: [], save: () => {} },
    agentIndex: { initial: [], save: () => {} },
  });
}, 120_000);

forked('attack: drain the relayer without any valid passkey', () => {
  it('a forged approval makes the relayer send test ETH to a wallet the attacker controls', async () => {
    const before = await reader.getBalance({ address: RELAYER });
    const sellers = Array.from({ length: 20 }, () => `&seller=${[1, 2, 3, 4].map(() => privateKeyToAccount(generatePrivateKey()).address).join(',')}`).join('');
    const agent = privateKeyToAccount(generatePrivateKey()).address;
    const pk = passkey();
    const prep = await call('POST', '/r/prepare', { publicKey: pk.spki, query: `agent=${agent}&total=1${sellers}` });
    expect(prep.status, JSON.stringify(prep.json)).toBe(201);
    const account = prep.json['account'] as Address;
    const sub = await call('POST', '/demo/submit', forged(prep.json['hash'] as Hex));
    const after = await reader.getBalance({ address: RELAYER });
    const landed = await reader.getBalance({ address: account });
    console.log(`forged submit -> HTTP ${sub.status} ${String(sub.json['detail'])}; relayer ${before} -> ${after} wei; attacker-owned wallet ${account} now holds ${landed} wei`);
    expect(sub.status).toBe(400);
    expect(before - after, 'wei the relayer lost to one forged approval').toBe(0n);
  }, 180_000);
});

forked('attack: "test gas only for known agents" is self-service', () => {
  it('anyone becomes a known agent with a passkey they made, then draws 0.006 test ETH per key', async () => {
    const agent = privateKeyToAccount(generatePrivateKey()).address;
    await rpc('anvil_setBalance', [RELAYER, `0x${parseEther('1').toString(16)}`]);
    await setupVault(agent);
    const g = await call('POST', `/agent/${agent}/gas`);
    console.log(`self-made agent gas -> HTTP ${g.status} ${JSON.stringify(g.json)}`);
    expect(g.status, 'gas for an agent whose only principal is the attacker').toBe(400);
  }, 180_000);
});

forked('attack: the four-word code has unthrottled oracles', () => {
  it('GET /requests/<code> and POST /a/<code>/cancel answer without the lookup limiter', async () => {
    const agentKey = generatePrivateKey();
    const agent = privateKeyToAccount(agentKey).address;
    const query = `agent=${agent}&total=50`;
    const expiresAt = Math.floor(Date.now() / 1000) + 600;
    const signature = await privateKeyToAccount(agentKey).signMessage({ message: requestMessage(query, expiresAt) });
    const opened = await call('POST', '/requests', { query, agent, expiresAt, signature });
    expect(opened.status).toBe(201);
    const code = String(opened.json['url']).split('/a/')[1]!;
    const words = code.split('-');
    let throttled = 0;
    for (let i = 0; i < 40; i++) {
      const guess = `${words[0]}-${words[1]}-${words[2]}-${i % 2 ? 'apples' : 'anchors'}`;
      if (guess === code) continue;
      const r = await call('GET', `/requests/${guess}`, undefined, '203.0.113.9');
      if (r.status !== 404) throttled++;
    }
    const cancel = await call('POST', `/a/${code}/cancel`, {}, '203.0.113.9');
    console.log(`40 wrong guesses, ${throttled} throttled; anonymous cancel -> ${JSON.stringify(cancel.json)}`);
    expect(throttled, 'guesses refused after the 20-miss limit').toBeGreaterThan(0);
  }, 60_000);
});

forked('attack: a withdrawal refunds someone else\'s deposit', () => {
  it('the Stripe refund follows the client-supplied vault, not the vault that paid out', async () => {
    await rpc('anvil_setBalance', [RELAYER, `0x${parseEther('1').toString(16)}`]);
    const victim = await setupVault(privateKeyToAccount(generatePrivateKey()).address);
    const w = webhook({ id: 'cs_test_victim1', amount_total: 50_000, payment_intent: 'pi_victim', metadata: { vault: victim.vault } });
    const minted = await call('POST', '/webhook', w.raw, 'stripe', { 'stripe-signature': w.sig });
    expect(minted.status, JSON.stringify(minted.json)).toBe(200);

    const attacker = await setupVault(privateKeyToAccount(generatePrivateKey()).address);
    const mintAbi = [{ type: 'function', name: 'mint', stateMutability: 'nonpayable', inputs: [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }], outputs: [] }] as const;
    const anyone = createWalletClient({ account: privateKeyToAccount(GAS_KEY), transport: http(RPC) });
    const h = await anyone.writeContract({ address: TOKEN, abi: mintAbi, functionName: 'mint', args: [attacker.vault, 500_000_000n], chain: null });
    await reader.waitForTransactionReceipt({ hash: h });

    const prep = await call('POST', '/r/prepare-action', { query: `action=withdraw&vault=${attacker.vault}&usd=500` });
    expect(prep.status, JSON.stringify(prep.json)).toBe(201);
    stripeCalls.length = 0;
    const out = await call('POST', '/demo/submit', { ...attacker.pk.assert(prep.json['hash'] as Hex), vault: victim.vault });
    console.log(`attacker withdraw from own vault, vault=victim -> ${JSON.stringify(out.json)}; Stripe calls ${JSON.stringify(stripeCalls)}`);
    const refunded = stripeCalls.find((c) => c.path === '/v1/refunds');
    expect(refunded?.body ?? '', 'refund of the victim deposit triggered by the attacker').not.toContain('pi_victim');
  }, 240_000);

  it('a refund that fails after the on-chain withdrawal reports "Nothing was moved"', async () => {
    await rpc('anvil_setBalance', [RELAYER, `0x${parseEther('1').toString(16)}`]);
    const v = await setupVault(privateKeyToAccount(generatePrivateKey()).address);
    const w = webhook({ id: 'cs_test_own1', amount_total: 10_000, payment_intent: 'pi_own', metadata: { vault: v.vault } });
    await call('POST', '/webhook', w.raw, 'stripe', { 'stripe-signature': w.sig });
    const balBefore = (await call('GET', `/demo/balance/${v.vault}`)).json['usd'];
    const prep = await call('POST', '/r/prepare-action', { query: `action=withdraw&vault=${v.vault}&usd=100` });
    stripeFails = true;
    const out = await call('POST', '/demo/submit', { ...v.pk.assert(prep.json['hash'] as Hex), vault: v.vault });
    stripeFails = false;
    const balAfter = (await call('GET', `/demo/balance/${v.vault}`)).json['usd'];
    console.log(`withdraw with failing refund -> HTTP ${out.status} ${JSON.stringify(out.json)}; vault ${String(balBefore)} -> ${String(balAfter)}`);
    expect(String(out.json['detail'])).not.toMatch(/Nothing was approved, moved or charged/);
  }, 240_000);
});

forked('a restart between the confirm sheet and the passkey signature', () => {
  it('a fresh app built from the stored approvals takes the signature for an approval the old app prepared', async () => {
    const ops = new Map<Hex, unknown>();
    const codes = new Map<string, string>();
    const restartable = () => createApp({
      env: { ...CONTRACTS, STRIPE_SECRET_KEY: 'sk_test_redteam', STRIPE_WEBHOOK_SECRET: WHSEC, RAMP_RPC_URL: RPC, RAMP_GAS_KEY: GAS_KEY, RAMP_ORIGIN: 'https://approve.crow.direct' },
      store: memoryStore(),
      vaultIndex: { initial: [], save: () => {} },
      requests: { initial: [], save: () => {} },
      agentIndex: { initial: [], save: () => {} },
      pendingOps: { initial: [...ops] as Array<[Hex, never]>, save: (h, e) => void (e ? ops.set(h, structuredClone(e)) : ops.delete(h)) },
      opCodes: { initial: [...codes], save: (h, c) => void (c === null ? codes.delete(h) : codes.set(h, c)) },
    });
    const before = await restartable();
    const pk = passkey();
    const agent = privateKeyToAccount(generatePrivateKey()).address;
    const prep = await before(new Request('https://approve.crow.direct/r/prepare', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ publicKey: pk.spki, query: `agent=${agent}&total=10&perPurchase=2&perDay=4&days=30` }) }), '198.51.100.21');
    const prepared = (await prep.json()) as Record<string, unknown>;
    expect(prep.status, JSON.stringify(prepared)).toBe(201);
    expect(ops.has(prepared['hash'] as Hex)).toBe(true);
    const after = await restartable();
    const done = await after(new Request('https://approve.crow.direct/demo/submit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(pk.assert(prepared['hash'] as Hex)) }), '198.51.100.21');
    expect(done.status, await done.clone().text()).toBe(200);
    expect(ops.size).toBe(0);
    const again = await after(new Request('https://approve.crow.direct/demo/submit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(pk.assert(prepared['hash'] as Hex)) }), '198.51.100.21');
    expect(again.status).toBe(400);
  }, 180_000);
});

forked('attack: a stranger lists a vault under the agent\'s own vault name', () => {
  const SHOWN = ['vault', 'grant', 'balance', 'budget', 'links', 'state', 'canBuy', 'module'];
  const identity = (v: Record<string, unknown>) => JSON.stringify(Object.fromEntries(Object.entries(v).filter(([k]) => !SHOWN.includes(k))));
  beforeAll(async () => {
    app = await createApp({
      env: { ...CONTRACTS, STRIPE_SECRET_KEY: 'sk_test_redteam', STRIPE_WEBHOOK_SECRET: WHSEC, RAMP_RPC_URL: RPC, RAMP_GAS_KEY: GAS_KEY, RAMP_ORIGIN: 'https://approve.crow.direct' },
      store: memoryStore(),
      vaultIndex: { initial: [], save: () => {} },
      requests: { initial: [], save: () => {} },
      agentIndex: { initial: [], save: () => {} },
    });
  }, 120_000);

  async function signedSetup(agentKey: Hex, extra: string) {
    const agent = privateKeyToAccount(agentKey).address;
    const query = `agent=${agent}&total=100&perPurchase=10&perDay=20&days=30${extra}`;
    const expiresAt = Math.floor(Date.now() / 1000) + 600;
    const signature = await privateKeyToAccount(agentKey).signMessage({ message: requestMessage(query, expiresAt) });
    const opened = await call('POST', '/requests', { query, agent, expiresAt, signature }, '198.51.100.31');
    expect(opened.status, JSON.stringify(opened.json)).toBe(201);
    const code = String(opened.json['url']).split('/a/')[1]!;
    const pk = passkey();
    const prep = await call('POST', '/r/prepare', { publicKey: pk.spki, code }, '198.51.100.31');
    expect(prep.status, JSON.stringify(prep.json)).toBe(201);
    const done = await call('POST', '/demo/submit', pk.assert(prep.json['hash'] as Hex), '198.51.100.31');
    expect(done.status, JSON.stringify(done.json)).toBe(200);
    return done.json['vault'] as Address;
  }

  async function strangerSetup(agent: Address, extra: string) {
    const pk = passkey();
    const prep = await call('POST', '/r/prepare', { publicKey: pk.spki, query: `agent=${agent}&total=1&perPurchase=1&perDay=1&days=30${extra}` }, '203.0.113.66');
    expect(prep.status, JSON.stringify(prep.json)).toBe(201);
    const done = await call('POST', '/demo/submit', pk.assert(prep.json['hash'] as Hex), '203.0.113.66');
    expect(done.status, JSON.stringify(done.json)).toBe(200);
    return done.json['vault'] as Address;
  }

  it.each([
    ['the four words the page picks', ''],
    ['a name the agent chose', '&vaultName=Acme%20main'],
  ])('with %s, the agent\'s lookup cannot tell its principal\'s vault from the stranger\'s', async (_how, extra) => {
    await rpc('anvil_setBalance', [RELAYER, `0x${parseEther('1').toString(16)}`]);
    const agentKey = generatePrivateKey();
    const agent = privateKeyToAccount(agentKey).address;
    const mine = await signedSetup(agentKey, extra);
    const theirs = await strangerSetup(agent, extra);
    const look = await call('GET', `/agent/${agent}`);
    expect(look.status, JSON.stringify(look.json)).toBe(200);
    const vaults = look.json['vaults'] as Array<Record<string, unknown>>;
    const a = vaults.find((v) => String(v['vault']).toLowerCase() === mine.toLowerCase());
    const b = vaults.find((v) => String(v['vault']).toLowerCase() === theirs.toLowerCase());
    console.log(`lookup for ${agent}: principal's vault ${identity(a ?? {})}, stranger's vault ${identity(b ?? {})}`);
    expect(a, 'the principal\'s vault is listed').toBeDefined();
    if (b) expect(identity(b), 'what tells the stranger\'s vault apart, besides its address').not.toBe(identity(a!));
    expect(a!['requestedByYou']).toBe(true);
    expect(b?.['requestedByYou'] ?? false).toBe(false);
    expect(b?.['name']).toBeUndefined();
  }, 240_000);
});

forked('attack: a seller the card no longer lists keeps the checked label', () => {
  it('after the card changes its seller, a restart still names the old payout as Crow\'s test seller', async () => {
    const { knownSellers, sellerLabel } = await import('./request.ts');
    const adj = { primary: '0x' + '71'.repeat(20), fallback: '0x' + '72'.repeat(20), appeal: '0x' + '73'.repeat(20) };
    const OLD = '0x' + '0a'.repeat(20);
    const NEW = '0x' + '0b'.repeat(20);
    let seller = OLD;
    const before = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === 'https://cards.example/agent.json') return new Response(JSON.stringify({ type: 'crow-agent', seller, name: "Crow's test seller" }));
      if (url === 'https://ops.example/.well-known/holdback.json') return new Response(JSON.stringify({ demo: { adjudicators: Object.entries(adj).map(([role, address]) => ({ role, address })) } }));
      return before(input as RequestInfo, init);
    }) as typeof fetch;
    const env = { ...CONTRACTS, STRIPE_SECRET_KEY: 'sk_test_redteam', STRIPE_WEBHOOK_SECRET: WHSEC, RAMP_RPC_URL: RPC, RAMP_GAS_KEY: GAS_KEY, RAMP_ORIGIN: 'https://approve.crow.direct', RAMP_SELLER_CARDS: 'https://cards.example/agent.json', RAMP_DISCOVERY: 'https://ops.example/.well-known/holdback.json' };
    const boot = () => createApp({ env, store: memoryStore(), vaultIndex: { initial: [], save: () => {} }, requests: { initial: [], save: () => {} } });
    try {
      knownSellers.clear();
      await boot();
      const old = [OLD, adj.primary, adj.fallback, adj.appeal].join(',');
      expect(sellerLabel(old)).toContain("Crow's test seller");
      seller = NEW;
      await boot();
      expect(sellerLabel([NEW, adj.primary, adj.fallback, adj.appeal].join(','))).toContain("Crow's test seller");
      expect(sellerLabel(old), 'the payout the card dropped').not.toContain("Crow's test seller");
    } finally {
      globalThis.fetch = before;
      knownSellers.clear();
    }
  }, 120_000);
});

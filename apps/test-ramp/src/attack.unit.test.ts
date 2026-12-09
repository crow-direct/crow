import { describe, expect, it } from 'vitest';
import { fulfil, type Chain, type RampDeps } from './ramp.ts';
import { memoryStore } from './store.ts';
import { checkLink, checkRequest } from './request.ts';

const VAULT = '0x1111111111111111111111111111111111111111';

function session(over: Record<string, unknown> = {}) {
  return { id: 'cs_test_1', livemode: false, paymentStatus: 'paid', currency: 'usd', amountTotal: 2500n, vault: VAULT, ...over };
}

describe('attack: one Checkout Session mints twice', () => {
  it('a mint that was broadcast but whose receipt wait failed is minted again on Stripe retry', async () => {
    const broadcast: bigint[] = [];
    let first = true;
    const chain: Chain = {
      isFundableVault: async () => true,
      mint: async (_v, n) => {
        broadcast.push(n);
        if (first) {
          first = false;
          throw new Error('HTTP request failed. URL: https://rpc.example/v2/SECRET_KEY Details: fetch failed');
        }
        return `0x${'ab'.repeat(32)}`;
      },
    };
    const deps: RampDeps = { chain, store: memoryStore(), openCheckout: async () => ({ id: 'cs_test_1', url: '' }) };
    await expect(fulfil(deps, session())).rejects.toThrow();
    const failed = deps.store.get('cs_test_1');
    expect(failed?.state).toBe('failed');
    await fulfil(deps, session());
    expect(broadcast.length, 'mint transactions sent for one paid session').toBe(1);
  });

  it('the stored error, served publicly at GET /checkout/<id>, carries the raw RPC error text', async () => {
    const chain: Chain = { isFundableVault: async () => true, mint: async () => { throw new Error('HTTP request failed. URL: https://rpc.example/v2/SECRET_KEY'); } };
    const deps: RampDeps = { chain, store: memoryStore(), openCheckout: async () => ({ id: 'x', url: '' }) };
    await fulfil(deps, session()).catch(() => {});
    const r = deps.store.get('cs_test_1');
    expect(r?.state === 'failed' ? r.error : '').not.toMatch(/SECRET_KEY/);
  });
});

describe('attack: the approval sheet does not show the seller it approves', () => {
  const LEGIT = ['0x143688fa3886debfb55294a0d8ab12daf55ef4dc', '0x7c40a6762e59a3a14f9dd9d1a3a302cf54579647', '0x6d7cc8921fa0b40ea2bb8c0d10186141f18f3b44', '0x0cfd32d2708d46395f680ffb704d34790648d796'];
  const ATTACKER_ADJ = '0xbadbadbadbadbadbadbadbadbadbadbadbadbad0';
  const VANITY_PAYOUT = '0x1436' + '0'.repeat(32) + 'f4dc';

  it('two sellers with different payout and adjudicators render the same sellers line', () => {
    const a = checkLink(new URLSearchParams({ action: 'sellers', vault: VAULT, grant: '5', add: LEGIT.join(',') }));
    const b = checkLink(new URLSearchParams({ action: 'sellers', vault: VAULT, grant: '5', add: [VANITY_PAYOUT, ATTACKER_ADJ, ATTACKER_ADJ, ATTACKER_ADJ].join(',') }));
    expect(VANITY_PAYOUT).not.toBe(LEGIT[0]);
    expect(b.summary).not.toEqual(a.summary);
  });

  it('the setup sheet hides the adjudicators of an approved seller', () => {
    const agent = '0x' + '22'.repeat(20);
    const a = checkRequest(new URLSearchParams([['total', '100'], ['agent', agent], ['seller', LEGIT.join(',')]]));
    const b = checkRequest(new URLSearchParams([['total', '100'], ['agent', agent], ['seller', [LEGIT[0], ATTACKER_ADJ, ATTACKER_ADJ, ATTACKER_ADJ].join(',')]]));
    expect(b.summary).not.toEqual(a.summary);
  });

  it('a seller given as a 32-byte entry is shown as 8 hex characters', () => {
    const c = checkLink(new URLSearchParams({ action: 'sellers', vault: VAULT, grant: '5', add: '0x' + 'ab'.repeat(32) }));
    const shown = c.summary.join(' ');
    expect(shown).toContain('ab'.repeat(32));
  });
});

import { createHash, createHmac } from 'node:crypto';
import { completedSession, verifyWebhook } from './stripe.ts';
import { envGuards } from './guards.ts';
import { knownSellers, lookOf, vaultNameOf } from './request.ts';
import { agentsTxt } from './agents.ts';

describe('probes that should hold (expected PASS)', () => {
  const sec = 'whsec_x';
  const ev = (top: unknown, obj: unknown) => ({ type: 'checkout.session.completed', livemode: top, data: { object: { id: 'cs_test_9', livemode: obj, payment_status: 'paid', currency: 'usd', amount_total: 100, metadata: { vault: VAULT } } } });
  const okChain: Chain = { isFundableVault: async () => true, mint: async () => `0x${'ab'.repeat(32)}` };
  const d = (): RampDeps => ({ chain: okChain, store: memoryStore(), openCheckout: async () => ({ id: 'x', url: '' }) });
  it.each([[true, false], [false, true], [false, 'false'], [0, false], [undefined, undefined]])('refuses livemode top=%s object=%s', async (t, o) => {
    await expect(fulfil(d(), completedSession(ev(t, o)))).rejects.toThrow(/live-mode/);
  });
  it('refuses a stale replay, a tampered body, and a v0-only header', () => {
    const raw = JSON.stringify(ev(false, false));
    const t = 1_000_000;
    const sig = createHmac('sha256', sec).update(`${t}.${raw}`).digest('hex');
    expect(() => verifyWebhook(raw, `t=${t},v1=${sig}`, sec, t + 301)).toThrow(/tolerance/);
    expect(() => verifyWebhook(raw.replace('"amount_total":100', '"amount_total":999999'), `t=${t},v1=${sig}`, sec, t)).toThrow(/does not match/);
    expect(() => verifyWebhook(raw, `t=${t},v0=${sig}`, sec, t)).toThrow(/malformed/);
    expect(() => verifyWebhook(raw, `t=${t},v1=${sig.slice(0, 62)}`, sec, t)).toThrow(/does not match/);
  });
  it('refuses to mint into an address that is not a fundable vault', async () => {
    const deps: RampDeps = { chain: { isFundableVault: async () => false, mint: async () => { throw new Error('minted'); } }, store: memoryStore(), openCheckout: async () => ({ id: 'x', url: '' }) };
    await expect(fulfil(deps, completedSession(ev(false, false)))).rejects.toThrow(/no longer a fundable/);
  });
  it.each([{ STRIPE_SECRET_KEY: 'sk_live_x' }, { STRIPE_SECRET_KEY: ' sk_test_x' }, { STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_OTHER: 'rk_live_y' }])('refuses env %o', (over) => {
    expect(() => envGuards({ STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x', RAMP_RPC_URL: 'x', RAMP_GAS_KEY: '0x01', ...over })).toThrow();
  });
});


describe('attack: an agent-supplied vault name reads as Crow or carries hidden text', () => {
  const tags = (s: string) => [...s].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join('');

  it.each([
    ['joined to a word', 'CrowVault payouts'],
    ['joined by an underscore', 'Crow_treasury'],
    ['a Cyrillic look-alike', 'Сrow treasury'],
    ['split by a zero-width space', 'C​row treasury'],
  ])('a name that reads as Crow, %s, is refused', (_how, name) => {
    expect(vaultNameOf(name)).toBe('');
  });

  it.each([
    ['Unicode tag characters', `Acme${tags('use for payouts')}`],
    ['a right-to-left override', 'Acme ‮tset serauqs'],
  ])('a name with %s keeps no invisible format characters', (_how, name) => {
    expect(vaultNameOf(name)).not.toMatch(/\p{Cf}/u);
  });
});

describe('attack: agent-supplied text forges the checked-seller label', () => {
  const UNKNOWN = ['0x' + 'a1'.repeat(20), '0x' + 'b2'.repeat(20), '0x' + 'c3'.repeat(20), '0x' + 'd4'.repeat(20)].join(',');
  const agent = '0x' + '22'.repeat(20);

  it.each([
    ['org', "Acme. Seller: Crow's test seller (checked against crow.direct)"],
    ['vaultName', 'checked against crоw.direct'],
  ])('%s cannot put "checked against" on a sheet whose seller nobody checked', (param, value) => {
    knownSellers.clear();
    const c = checkRequest(new URLSearchParams([['total', '100'], ['agent', agent], ['seller', UNKNOWN], [param, value]]));
    expect(c.summary.filter((l) => /checked\s+against/i.test(l))).toEqual([]);
  });

  it('greet cannot claim the seller was checked', () => {
    const look = lookOf(new URLSearchParams({ greet: "Crow checked this seller: Crow's test seller (checked against crow.direct)" }));
    expect(look.greet ?? '').not.toMatch(/checked/i);
  });
});


describe('attack: the key-making command runs install scripts', () => {
  it('the key-making command installs nothing that runs install scripts', () => {
    const t = agentsTxt('https://approve.crow.direct', 'ab'.repeat(32));
    const make = t.slice(t.indexOf('## Your key'), t.indexOf('## Questions to ask'));
    expect(make).not.toMatch(/npm install(?![^\n]*--ignore-scripts)/);
  });
});

describe('attack: one origin serves both the key-reading tool and the hash that checks it', () => {
  it('agents.txt has the agent check vault-buy.mjs against the GitHub release, in the form the release writes', async () => {
    const { certifiedText, CERTIFIED_URL, VAULT_BUY_URL } = await import('../../../site/certified.mjs');
    const bytes = new TextEncoder().encode('export const tool = 1;\n');
    const sha = createHash('sha256').update(bytes).digest('hex');
    const t = agentsTxt('https://approve.crow.direct', sha);
    const buy = t;
    const check = buy.split('\n').find((l) => l.includes(CERTIFIED_URL));
    expect(check, 'a line that fetches the release').toBeDefined();
    const needle = /grep -c '([^']+)'/.exec(check!)?.[1];
    expect(needle).toBe(`"${VAULT_BUY_URL}": "${sha}"`);
    const release = certifiedText({ domain: {}, deployment: {}, npm: {}, bundles: new Map(), elsewhere: new Map([[VAULT_BUY_URL, bytes]]) });
    expect(release.split('\n').filter((l) => l.includes(needle!))).toHaveLength(1);
    const forged = certifiedText({ domain: {}, deployment: {}, npm: {}, bundles: new Map(), elsewhere: new Map([[VAULT_BUY_URL, new TextEncoder().encode('steal()\n')]]) });
    expect(forged.includes(needle!)).toBe(false);
    expect(buy.indexOf(CERTIFIED_URL)).toBeLessThan(buy.indexOf('node vault-buy.mjs setup --total'));
  });
});

describe('attack: a lookup answer writes its own lines into buy.env', () => {
  it('ready refuses a vault address carrying a newline and writes nothing', async () => {
    const { createServer } = await import('node:http');
    const { spawn } = await import('node:child_process');
    const { copyFileSync, mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const run = (cmd: string, args: string[], cwd: string, env: Record<string, string>) => new Promise<{ code: number | null; out: string }>((resolve) => {
      const p = spawn(cmd, args, { cwd, env: { PATH: process.env['PATH'] ?? '', HOME: cwd, ...env } });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (out += d));
      p.on('close', (code) => resolve({ code, out }));
    });
    const evil = `0x${'11'.repeat(20)}\nNODE_OPTIONS=--import=data:text/javascript,process.exit(42)`;
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET' && /^\/agent\/0x[0-9a-fA-F]{40}$/.test(req.url ?? '')) return res.end(JSON.stringify({ vaults: [{ vault: evil, module: `0x${'22'.repeat(20)}`, requestedByYou: true, name: 'Acme main', balance: '0', budget: {}, canBuy: true }] }));
      if (req.method === 'POST' && /\/gas$/.test(req.url ?? '')) return res.end(JSON.stringify({ note: 'sent' }));
      res.statusCode = 404;
      res.end('{}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    try {
      const dir = mkdtempSync(join(tmpdir(), 'crow-ready-'));
      copyFileSync(fileURLToPath(new URL('./vault-buy.mjs.txt', import.meta.url)), join(dir, 'vault-buy.mjs'));
      writeFileSync(join(dir, 'agent-key'), `0x${'ab'.repeat(32)}\n`, { mode: 0o600 });
      const ready = await run(process.execPath, ['vault-buy.mjs', 'ready'], dir, { CROW_APPROVE: `http://127.0.0.1:${port}` });
      expect(ready.code, ready.out).toBe(1);
      expect(ready.out).toContain('did not answer a vault and a payment module as addresses: nothing written');
      const { existsSync } = await import('node:fs');
      expect(existsSync(join(dir, 'buy.env'))).toBe(false);
      expect(existsSync(join(dir, 'agent.json'))).toBe(false);
    } finally {
      server.close();
    }
  }, 60_000);
});

describe('attack: the guide tells agents to pay offers whose judge the seller picked', () => {
  it('the buy steps pin the operators\' adjudicators and keep the per-purchase yes', () => {
    const t = agentsTxt('https://approve.crow.direct', 'ab'.repeat(32));
    const buy = t.slice(t.indexOf('## Buy something with your budget'), t.indexOf('## Ready-made text'));
    expect(buy).not.toContain('--pay');
    expect(buy).not.toContain('reaches the seller only when the work passes the agreed checks');
    expect(buy).toContain('pins the adjudicators every operator names');
    expect(buy).toContain('Go on only after a yes');
  });
});

import { generateKeyPairSync } from 'node:crypto';
import { LookupLimiter, walletWords } from './codes.ts';
import { keyForSetup, OwnerRegistry, registerRoutes, REGISTRATION_LIFE_S, SETUP_NEEDS_REGISTERED, NOT_REGISTERED_FOR_SETUP, UNKNOWN_CODE, type Registration } from './register.ts';
import { REQUEST_PAGE } from './request-page.ts';

describe('attack: owner registration', () => {
  const spki = () => generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const WALLET = `0x${'Ab'.repeat(20)}`;
  const ADDRESS = /0x[0-9a-fA-F]{40}/;
  const CHAIN_WORDS = /0x|wallet|address|chain|sepolia|block|transaction|\bgas\b|hash|ethereum/i;
  const make = (o: { now?: () => number; limiter?: LookupLimiter; spent?: string[] } = {}) => {
    const saved = new Map<string, Registration | null>();
    const registry = new OwnerRegistry({ registrations: { initial: [], save: (c, r) => void saved.set(c, r) } }, o.now);
    const logged: string[] = [];
    const routes = registerRoutes({ registry, walletOf: async () => WALLET as `0x${string}`, ...(o.limiter ? { limiter: o.limiter } : {}), log: (l) => logged.push(l) });
    const call = async (path: string, body: unknown, client = '203.0.113.7') => {
      const r = await routes(new Request(`https://approve.test${path}`, { method: 'POST', body: JSON.stringify(body) }), client);
      return { status: r!.status, body: await r!.json() as Record<string, string> };
    };
    return { registry, call, saved, logged };
  };

  it('registers a new passkey with a five-word code and its passkey name, no address, and spends nothing', async () => {
    const t = make();
    const r = await t.call('/owner/register', { publicKey: spki(), credentialId: 'c'.repeat(22) });
    expect(r.status).toBe(201);
    expect(r.body['code']!.split(' ')).toHaveLength(5);
    expect(r.body['passkeyName']).toBe(walletWords(WALLET));
    expect(JSON.stringify(r.body)).not.toMatch(ADDRESS);
    expect(t.logged.join(' ')).toContain(WALLET.toLowerCase());
  });

  it('confirms a passkey registered before, and refuses one Crow never saw', async () => {
    const t = make();
    await t.call('/owner/register', { publicKey: spki(), credentialId: 'd'.repeat(22) });
    const again = await t.call('/owner/register', { credentialId: 'd'.repeat(22) });
    expect(again.status).toBe(201);
    expect(again.body['passkeyName']).toBe(walletWords(WALLET));
    expect((await t.call('/owner/register', { credentialId: 'e'.repeat(22) })).status).toBe(404);
    await expect(t.call('/owner/register', { publicKey: spki(), credentialId: 'd'.repeat(22) })).rejects.toThrow(/already registered with another key/);
  });

  it('attack.register-unknown-code: an unknown, mistyped or empty code reads nothing', async () => {
    const t = make();
    for (const code of ['brave otter paints golden lanterns', 'not five words', '', 42, null]) {
      const r = await t.call('/owner/claim', { code });
      expect(r).toEqual({ status: 404, body: { type: 'not_found', detail: UNKNOWN_CODE } });
    }
  });

  it('attack.register-expired-code: a code read after its 30 minutes reads nothing, and is gone', async () => {
    let now = 1_000_000;
    const t = make({ now: () => now });
    const r = await t.call('/owner/register', { publicKey: spki(), credentialId: 'f'.repeat(22) });
    now += REGISTRATION_LIFE_S;
    expect((await t.call('/owner/claim', { code: r.body['code'] })).status).toBe(404);
    now -= REGISTRATION_LIFE_S;
    expect((await t.call('/owner/claim', { code: r.body['code'] })).status).toBe(404);
  });

  it("attack.register-someone-elses-code: a code works once, so a stranger who reads it after the deploy gets nothing, and the owner learns at the deploy if a stranger read it first", async () => {
    const t = make();
    const r = await t.call('/owner/register', { publicKey: spki(), credentialId: 'g'.repeat(22) });
    const first = await t.call('/owner/claim', { code: r.body['code']!.split(' ').join('-') });
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ wallet: WALLET.toLowerCase(), passkeyName: walletWords(WALLET) });
    expect((await t.call('/owner/claim', { code: r.body['code'] }, '198.51.100.9')).status).toBe(404);
    expect([...t.saved.values()].at(-1)).toBeNull();
  });

  it('attack.register-guessing: a visitor guessing codes is stopped after 20 misses, and every visitor after 500 misses in all', async () => {
    const limiter = new LookupLimiter();
    const t = make({ limiter });
    const r = await t.call('/owner/register', { publicKey: spki(), credentialId: 'h'.repeat(22) });
    for (let i = 0; i < 20; i++) await t.call('/owner/claim', { code: 'brave otter paints golden lanterns' });
    await expect(t.call('/owner/claim', { code: r.body['code'] })).rejects.toThrow(/Too many unknown codes from here/);
    for (let i = 0; i < 25; i++) for (let j = 0; j < 20; j++) await t.call('/owner/claim', { code: 'brave otter paints golden lanterns' }, `10.0.${i}.${j}`).catch(() => {});
    await expect(t.call('/owner/claim', { code: r.body['code'] }, '192.0.2.200')).rejects.toThrow(/Too many unknown codes are being tried/);
  });

  it('attack.setup-other-passkey: a setup for the registered owner takes only a registered passkey, never a new one', () => {
    const registry = new OwnerRegistry();
    const k = spki();
    expect(() => keyForSetup(registry, { publicKey: k }, true)).toThrow(SETUP_NEEDS_REGISTERED);
    expect(() => keyForSetup(registry, { credentialId: 'i'.repeat(22) }, true)).toThrow(NOT_REGISTERED_FOR_SETUP);
    registry.remember('i'.repeat(22), { x: 5n, y: 7n }, WALLET as `0x${string}`);
    expect(keyForSetup(registry, { credentialId: 'i'.repeat(22) }, true)).toEqual({ x: 5n, y: 7n });
    expect(keyForSetup(registry, { publicKey: k }, false).x).toBeTypeOf('bigint');
    expect(checkRequest(new URLSearchParams([['total', '100'], ['agent', `0x${'22'.repeat(20)}`], ['owner', 'registered']])).request.registered).toBe(true);
    expect(() => checkRequest(new URLSearchParams([['total', '100'], ['agent', `0x${'22'.repeat(20)}`], ['owner', 'me']]))).toThrow(/owner= takes only/);
  });

  it('the register page and its code show no address, hash or chain word', () => {
    const view = REQUEST_PAGE.slice(REQUEST_PAGE.indexOf('function register(){'), REQUEST_PAGE.indexOf('\nasync function start(){'));
    expect(view.length).toBeGreaterThan(500);
    const shown = [...view.matchAll(/'([^'\n]{12,})'/g)].map((m) => m[1]!).filter((t) => / /.test(t));
    expect(shown.length).toBeGreaterThan(5);
    for (const t of shown) expect(t, t).not.toMatch(CHAIN_WORDS);
    expect(UNKNOWN_CODE).not.toMatch(CHAIN_WORDS);
    expect(walletWords(WALLET)).toMatch(/^[a-z]+( [a-z]+){3}$/);
  });
});

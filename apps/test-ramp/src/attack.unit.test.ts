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

import { generateKeyPairSync, randomBytes as rnd, sign as nodeSign, type KeyObject } from 'node:crypto';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { LookupLimiter, passkeyName, PASSKEY_NAME_WORDS } from './codes.ts';
import { FUND_MISMATCH, FUND_NOT_SIGNED, FUND_STALE, FundGate, gateCheckout, NOT_FUND_CODE, NOT_OWNER_PASSKEY, OWNER_UNREAD, UNSIGNED_FUND } from './fund-gate.ts';
import { keyForSetup, MAX_STORED_TOKENS, MAX_STORED_TOKENS_PER_VAULT, OWNERS_FULL, STORED_FULL, pruneMessage, NO_TOKEN, USED_LINK_KEPT_S, type IssuedToken, type Registration, NOT_REGISTERED_FOR_SETUP, NOT_SIGNED, OwnerRegistry, registerRoutes, REGISTRATION_LIFE_S, SETUP_NEEDS_REGISTERED, tokenMessage, UNKNOWN_CODE, UNKNOWN_PASSKEY } from './register.ts';
import { REQUEST_PAGE } from './request-page.ts';

describe('attack: owner registration', () => {
  const ORIGIN = 'https://approve.test';
  const VAULT_A = `0x${'be'.repeat(20)}`;
  const ADDRESS = /0x[0-9a-fA-F]{40}/;
  const CHAIN_WORDS = /0x|wallet|address|chain|sepolia|block|transaction|\bgas\b|hash|ethereum/i;
  const passkey = () => {
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
    const assert = (challenge: string, o: { origin?: string; key?: KeyObject } = {}) => {
      const authenticatorData = Buffer.concat([Buffer.alloc(32, 7), Buffer.from([0x05]), Buffer.alloc(4)]);
      const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin: o.origin ?? ORIGIN }));
      const hash = createHash('sha256').update(clientDataJSON).digest();
      const signature = nodeSign('sha256', Buffer.concat([authenticatorData, hash]), { key: o.key ?? privateKey, dsaEncoding: 'der' });
      return { authenticatorData: authenticatorData.toString('base64url'), clientDataJSON: clientDataJSON.toString('base64url'), signature: signature.toString('base64url') };
    };
    return { spki, id: rnd(16).toString('base64url'), assert, privateKey };
  };
  const make = (o: { now?: () => number; budget?: (v: string, a: string) => boolean; limiter?: LookupLimiter; crowVaults?: string[] } = {}) => {
    const registry = new OwnerRegistry({}, o.now, o.crowVaults);
    const logged: string[] = [];
    const crow = privateKeyToAccount(generatePrivateKey());
    const routes = registerRoutes({ registry, walletOf: async (k) => `0x${k.x.toString(16).padStart(64, '0').slice(-40)}` as `0x${string}`, holdsBudget: async (v, a) => (o.budget ?? ((vv, aa) => vv === VAULT_A && aa.toLowerCase() === crow.address.toLowerCase()))(v, a), ...(o.limiter ? { limiter: o.limiter } : {}), log: (l) => logged.push(l) });
    const call = async (path: string, body: unknown, client = '203.0.113.7') => {
      const r = (await routes(new Request(`${ORIGIN}${path}`, { method: 'POST', body: JSON.stringify(body) }), client, ORIGIN))!;
      return { status: r.status, body: await r.json() as Record<string, string> };
    };
    const issue = async (signer = crow, vault = VAULT_A, asked: 'owner' | 'bot' = 'owner') => {
      const token = rnd(32).toString('base64url');
      const expiresAt = registry.now() + 3600;
      const r = await call('/owner/tokens', { token, asked, agent: signer.address, vault, expiresAt, signature: await signer.signMessage({ message: tokenMessage(token, asked, expiresAt) }) });
      return { token, r };
    };
    const register = async (token: string, pk: ReturnType<typeof passkey>, o2: { existing?: boolean; origin?: string; key?: KeyObject } = {}) => {
      const ch = await call('/owner/challenge', { token });
      const challenge = ch.body['challenge'] ?? 'none';
      return call('/owner/register', { token, challenge, credentialId: pk.id, ...(o2.existing ? {} : { publicKey: pk.spki }), ...pk.assert(challenge, o2) });
    };
    return { registry, call, issue, register, logged, crow };
  };

  it('registers a passkey from a Crow-issued link, after the passkey signs a server challenge, with a six-word name bound to the code and no address', async () => {
    const t = make();
    const { token, r: issued } = await t.issue();
    expect(issued.status).toBe(201);
    const pk = passkey();
    const r = await t.register(token, pk);
    expect(r.status).toBe(201);
    expect(r.body['code']!.split(' ')).toHaveLength(5);
    expect(r.body['passkeyName']!.split(' ')).toHaveLength(PASSKEY_NAME_WORDS);
    expect(JSON.stringify(r.body)).not.toMatch(ADDRESS);
    expect(t.logged.join(' ')).toContain(t.crow.address.toLowerCase());
    const claim = await t.call('/owner/claim', { code: r.body['code'] });
    expect(claim.body['issuer']).toBe(t.crow.address.toLowerCase());
    expect(claim.body['passkeyName']).toBe(r.body['passkeyName']);
    expect(claim.body['passkeyName']).toBe(passkeyName(claim.body['wallet']!, r.body['code']!));
  });

  it('keeps the passkey name the person typed, cleaned, and the register link then reads as used with that name, for a new and for an existing passkey', async () => {
    let now = 1_800_000_000;
    const t = make({ now: () => now });
    const link = async (token: string) => (await t.call('/owner/link', { token })).body as Record<string, unknown>;
    const { token } = await t.issue();
    expect(await link(token)).toEqual({ state: 'open' });
    const pk = passkey();
    const ch = (await t.call('/owner/challenge', { token })).body['challenge']!;
    const r = await t.call('/owner/register', { token, challenge: ch, credentialId: pk.id, publicKey: pk.spki, label: 'Rafa\u0000‮ laptop · 9 Dec 2026, 15:40', ...pk.assert(ch) });
    expect(r.body['label']).toBe('Rafa laptop · 9 Dec 2026, 15:40');
    expect(await link(token)).toEqual({ state: 'used', usedAt: now, passkey: 'Rafa laptop · 9 Dec 2026, 15:40' });
    await t.call('/owner/claim', { code: r.body['code'] });
    expect(t.registry.known(pk.id)!.label).toBe('Rafa laptop · 9 Dec 2026, 15:40');
    const { token: again } = await t.issue();
    now += 60;
    const second = await t.register(again, pk, { existing: true });
    expect(second.body['label']).toBe('Rafa laptop · 9 Dec 2026, 15:40');
    expect(await link(again)).toEqual({ state: 'used', usedAt: now, passkey: 'Rafa laptop · 9 Dec 2026, 15:40' });
    const { token: plain } = await t.issue();
    expect((await t.register(plain, passkey())).body['label']).toBe('Crow owner');
    expect(await link(rnd(32).toString('base64url'))).toEqual({ state: 'expired' });
    expect(await link('not a token')).toEqual({ state: 'expired' });
    const { token: late } = await t.issue();
    now += 3601;
    expect(await link(late)).toEqual({ state: 'expired' });
    expect((await link(again)).state).toBe('used');
    now += 86_400;
    await t.issue();
    expect(await link(again)).toEqual({ state: 'expired' });
  });

  it('attack.register-used-link-count: used links neither evict an open link nor count against the caps, and a used link opens nothing again', async () => {
    const t = make();
    const used: string[] = [];
    for (let i = 0; i < 4; i++) {
      const { token } = await t.issue();
      expect((await t.register(token, passkey())).status).toBe(201);
      used.push(token);
    }
    const open = await Promise.all([t.issue(), t.issue(), t.issue()]);
    for (const { token } of open) expect((await t.call('/owner/link', { token })).body).toEqual({ state: 'open' });
    expect(await Promise.all(used.map(async (token) => (await t.call('/owner/link', { token })).body['state']))).toEqual(['used', 'used', 'used', 'used']);
    for (const token of used) await expect(t.call('/owner/challenge', { token })).rejects.toThrow(NO_TOKEN);
  });

  it('attack.register-used-link-restart: a used link stays used after a restart from the stored records, so it opens no challenge and no code', async () => {
    const stored = new Map<string, unknown>();
    const save = (key: string, value: unknown) => void (value === null ? stored.delete(key) : stored.set(key, structuredClone(value)));
    let now = 1_800_000_000;
    const before = new OwnerRegistry({ save }, () => now);
    const token = rnd(32).toString('base64url');
    before.issue(token, `0x${'c1'.repeat(20)}`, VAULT_A as `0x${string}`, now + 3600);
    before.open(token, `0x${'0a'.repeat(20)}`, rnd(16).toString('base64url'), { x: 1n, y: 2n }, 'Crow owner · 9 Dec 2026, 15:40');
    const of = <V>(prefix: string) => [...stored].filter(([k]) => k.startsWith(prefix)).map(([k, v]): [string, V] => [k.slice(prefix.length), v as V]);
    now += 60;
    const after = new OwnerRegistry({ save, tokens: of<IssuedToken>('owner-token:'), registrations: of<Registration>('owner-reg:').map(([, r]) => r) }, () => now);
    expect(after.linkState(token)).toEqual({ state: 'used', usedAt: now - 60, passkey: 'Crow owner · 9 Dec 2026, 15:40' });
    expect(after.live(token)).toBeNull();
    expect(() => after.challenge(token)).toThrow(NO_TOKEN);
    expect(() => after.open(token, `0x${'0b'.repeat(20)}`, rnd(16).toString('base64url'), { x: 3n, y: 4n })).toThrow(NO_TOKEN);
  });

  it('attack.register-used-link-storage: a vault keeps at most 100 links and other vaults 5,000 in all, used and superseded included, Crow\'s own vault still makes links, and an hour after expiry they are gone', () => {
    const stored = new Map<string, unknown>();
    const save = (key: string, value: unknown) => void (value === null ? stored.delete(key) : stored.set(key, value));
    let now = 1_800_000_000;
    const CROW = `0x${'c0'.repeat(20)}` as `0x${string}`;
    const reg = new OwnerRegistry({ save }, () => now, [CROW]);
    const hex = (i: number) => i.toString(16).padStart(40, '0');
    const use = (vault: `0x${string}`, i: number) => {
      const token = rnd(32).toString('base64url');
      reg.issue(token, `0x${'c1'.repeat(20)}`, vault, now + 3600);
      reg.open(token, `0x${hex(i)}`, rnd(16).toString('base64url'), { x: BigInt(i + 1), y: 1n });
      return token;
    };
    const issueOnly = (vault: `0x${string}`) => reg.issue(rnd(32).toString('base64url'), `0x${'c1'.repeat(20)}`, vault, now + 3600);
    const tokens = () => [...stored.keys()].filter((k) => k.startsWith('owner-token:')).length;
    const one = Array.from({ length: MAX_STORED_TOKENS_PER_VAULT }, (_, i) => use(VAULT_A as `0x${string}`, i));
    expect(() => issueOnly(VAULT_A as `0x${string}`)).toThrow(STORED_FULL);
    expect(new Set(one.map((t) => reg.linkState(t).state))).toEqual(new Set(['used']));
    const crow = Array.from({ length: MAX_STORED_TOKENS_PER_VAULT + 5 }, (_, i) => use(CROW, 100 + i));
    expect(new Set(crow.map((t) => reg.linkState(t).state))).toEqual(new Set(['used']));
    for (let i = MAX_STORED_TOKENS_PER_VAULT; i < MAX_STORED_TOKENS; i++) issueOnly(`0x${hex(0x1000 + Math.floor(i / MAX_STORED_TOKENS_PER_VAULT))}`);
    expect(tokens()).toBe(MAX_STORED_TOKENS + crow.length);
    expect(() => issueOnly(`0x${hex(0x9999)}`)).toThrow(STORED_FULL);
    expect(() => issueOnly(CROW)).not.toThrow();
    expect(new Set([...one, ...crow].map((t) => reg.linkState(t).state))).toEqual(new Set(['used']));
    now += 3600 + USED_LINK_KEPT_S;
    issueOnly(CROW);
    expect(tokens()).toBe(1);
  });

  const signedIssue = async (t: ReturnType<typeof make>) => {
    const token = rnd(32).toString('base64url');
    const expiresAt = t.registry.now() + 3600;
    const body = { token, asked: 'owner', agent: t.crow.address, vault: VAULT_A, expiresAt, signature: await t.crow.signMessage({ message: tokenMessage(token, 'owner', expiresAt) }) };
    expect((await t.call('/owner/tokens', body)).status).toBe(201);
    return { token, body };
  };

  it('attack.register-used-link-replay: replaying the signed request that issued a used link, after three later links of the same vault were used, opens no challenge', async () => {
    const t = make();
    const { token, body } = await signedIssue(t);
    expect((await t.register(token, passkey())).status).toBe(201);
    for (let i = 0; i < 3; i++) {
      const { token: later } = await t.issue();
      expect((await t.register(later, passkey())).status).toBe(201);
    }
    await expect(t.call('/owner/tokens', body)).rejects.toThrow();
    await expect(t.call('/owner/challenge', { token })).rejects.toThrow(NO_TOKEN);
  });

  it('attack.register-used-link-evicted-replay: an agent with budget in 334 other vaults uses 1,000 links, and a replay of the request that issued another vault\'s used link opens no challenge', async () => {
    const t = make();
    const { token, body } = await signedIssue(t);
    expect((await t.register(token, passkey())).status).toBe(201);
    const hex = (i: number) => i.toString(16).padStart(40, '0');
    for (let i = 0; i < 1_000; i++) {
      const filler = rnd(32).toString('base64url');
      t.registry.issue(filler, `0x${'c1'.repeat(20)}`, `0x${hex(0x1000 + Math.floor(i / 3))}`, t.registry.now() + 3600);
      t.registry.open(filler, `0x${hex(0x9000 + i)}`, rnd(16).toString('base64url'), { x: BigInt(i + 1), y: 1n });
    }
    await expect(t.call('/owner/tokens', body)).rejects.toThrow();
    await expect(t.call('/owner/challenge', { token })).rejects.toThrow(NO_TOKEN);
  });

  it('attack.register-used-link-same-second: a link used in the same second as three other links of its vault, but issued before them, still reads as used and cannot be issued again', async () => {
    const now = 1_800_000_000;
    const t = make({ now: () => now });
    const { token: first, body } = await signedIssue(t);
    const rest = [(await t.issue()).token, (await t.issue()).token, (await t.issue(t.crow, VAULT_A, 'bot')).token];
    for (const token of rest) expect((await t.register(token, passkey())).status).toBe(201);
    expect((await t.register(first, passkey())).status).toBe(201);
    expect((await t.call('/owner/link', { token: first })).body['state']).toBe('used');
    await expect(t.call('/owner/tokens', body)).rejects.toThrow();
  });

  it('attack.register-unissued-code: no link, a made-up link, a used link, or a link signed by an agent with no budget opens no code', async () => {
    const t = make();
    const pk = passkey();
    expect((await t.call('/owner/register', { publicKey: pk.spki, credentialId: pk.id })).body['detail']).toBe(NO_TOKEN);
    await expect(t.call('/owner/challenge', { token: rnd(32).toString('base64url') })).rejects.toThrow(NO_TOKEN);
    const stranger = privateKeyToAccount(generatePrivateKey());
    await expect(t.issue(stranger)).rejects.toThrow(/holds no budget/);
    const token = rnd(32).toString('base64url');
    const expiresAt = t.registry.now() + 3600;
    await expect(t.call('/owner/tokens', { token, agent: t.crow.address, vault: VAULT_A, expiresAt, signature: await stranger.signMessage({ message: tokenMessage(token, 'owner', expiresAt) }) })).rejects.toThrow(/signature does not match/);
    await expect(t.call('/owner/tokens', { token, asked: 'bot', agent: t.crow.address, vault: VAULT_A, expiresAt, signature: await t.crow.signMessage({ message: tokenMessage(token, 'owner', expiresAt) }) })).rejects.toThrow(/signature does not match/);
    const { token: once } = await t.issue();
    expect((await t.register(once, pk)).status).toBe(201);
    await expect(t.register(once, passkey())).rejects.toThrow(NO_TOKEN);
  });

  it('attack.register-off-curve-key: a key that is not a P-256 point, or a key the sender does not hold, is refused', async () => {
    const t = make();
    const pk = passkey();
    const off = Buffer.from(pk.spki, 'base64url');
    off[off.length - 1] ^= 1;
    const { token } = await t.issue();
    const ch = (await t.call('/owner/challenge', { token })).body['challenge']!;
    await expect(t.call('/owner/register', { token, challenge: ch, credentialId: pk.id, publicKey: off.toString('base64url'), ...pk.assert(ch) })).rejects.toThrow(/not a point on the P-256 curve/);
    const other = passkey();
    const unheld = await t.register(token, { ...pk, assert: (c: string) => other.assert(c) });
    expect(unheld).toEqual({ status: 400, body: { type: 'invalid', detail: NOT_SIGNED } });
    expect((await t.register(token, pk, { origin: 'https://evil.example' })).body['detail']).toBe(NOT_SIGNED);
  });

  it('attack.register-passkey-flood: an unclaimed registration stores no passkey, so it can neither fill the table nor be used for setup', async () => {
    const t = make();
    const pk = passkey();
    const { token } = await t.issue();
    await t.register(token, pk);
    expect(t.registry.known(pk.id)).toBeNull();
    expect(() => keyForSetup(t.registry, { credentialId: pk.id }, true)).toThrow(NOT_REGISTERED_FOR_SETUP);
    const { token: next } = await t.issue();
    expect((await t.register(next, pk, { existing: true })).body['detail']).toBe(UNKNOWN_PASSKEY);
  });

  it('attack.register-open-flood: one link opens one code, a wallet has one open code, and an issuer has at most three links', async () => {
    const t = make();
    const pk = passkey();
    const first = await t.register((await t.issue()).token, pk);
    const second = await t.register((await t.issue()).token, pk);
    expect((await t.call('/owner/claim', { code: first.body['code'] })).status).toBe(404);
    expect((await t.call('/owner/claim', { code: second.body['code'] })).status).toBe(200);
    const tokens = [];
    for (let i = 0; i < 4; i++) tokens.push((await t.issue()).token);
    await expect(t.call('/owner/challenge', { token: tokens[0] })).rejects.toThrow(NO_TOKEN);
    expect((await t.register(tokens[3]!, passkey())).status).toBe(201);
  });

  it('attack.register-token-flood: links are capped per vault, so one vault granting budgets to many agent keys holds at most three', async () => {
    const t = make({ budget: (v) => v === VAULT_A });
    const tokens: string[] = [];
    for (let i = 0; i < 6; i++) tokens.push((await t.issue(privateKeyToAccount(generatePrivateKey()))).token);
    const live = tokens.filter((x) => t.registry.live(x));
    expect(live).toEqual(tokens.slice(3));
  });

  it('attack.register-challenge-flood: one link opens at most three challenges, so it cannot crowd out other visitors', async () => {
    const t = make();
    const { token } = await t.issue();
    for (let i = 0; i < 3; i++) await t.call('/owner/challenge', { token });
    await expect(t.call('/owner/challenge', { token })).rejects.toThrow(/started too many times/);
    const { token: other } = await t.issue();
    expect((await t.call('/owner/challenge', { token: other })).status).toBe(200);
  });

  it('attack.register-claimed-flood: past 20 claimed passkeys from one vault, a claim says plainly that Crow is full and keeps the code', async () => {
    const t = make();
    for (let i = 0; i < 20; i++) {
      const r = await t.register((await t.issue()).token, passkey());
      expect((await t.call('/owner/claim', { code: r.body['code'] })).status).toBe(200);
    }
    const last = await t.register((await t.issue()).token, passkey());
    expect(await t.call('/owner/claim', { code: last.body['code'] })).toEqual({ status: 503, body: { type: 'full', detail: OWNERS_FULL } });
    expect((await t.call('/owner/claim', { code: last.body['code'] })).status).toBe(503);
    expect(OWNERS_FULL).not.toMatch(CHAIN_WORDS);
  });

  it('attack.register-global-flood: 334 other vaults at their cap fill the shared table, and Crow\'s own vault still mints and stores passkeys', async () => {
    const t = make({ budget: () => true, crowVaults: [VAULT_A] });
    for (let i = 0; i < 334; i++) {
      const v = `0x${i.toString(16).padStart(40, '0')}`;
      for (let j = 0; j < 3; j++) await t.issue(t.crow, v).catch(() => {});
    }
    await expect(t.issue(t.crow, `0x${'99'.repeat(20)}`)).rejects.toThrow(/Too many register links are waiting/);
    const { token, r } = await t.issue();
    expect(r.status).toBe(201);
    const reg = await t.register(token, passkey());
    expect((await t.call('/owner/claim', { code: reg.body['code'] })).status).toBe(200);
  });

  it('attack.register-bot-evicts-owner: a listed bot keeps at most one open link, and its links never evict the link an owner asked for', async () => {
    const t = make();
    const { token: mine } = await t.issue(t.crow, VAULT_A, 'owner');
    const bots: string[] = [];
    for (let i = 0; i < 5; i++) bots.push((await t.issue(t.crow, VAULT_A, 'bot')).token);
    expect(t.registry.live(mine)).not.toBeNull();
    expect(bots.filter((x) => t.registry.live(x))).toEqual([bots[4]]);
    expect((await t.register(mine, passkey())).status).toBe(201);
  });

  it('attack.register-prune: only an agent with a budget in the vault clears its passkeys, it keeps the listed owners, and a full vault takes owners again', async () => {
    const t = make();
    const keepers: string[] = [];
    for (let i = 0; i < 20; i++) {
      const r = await t.register((await t.issue()).token, passkey());
      const c = await t.call('/owner/claim', { code: r.body['code'] });
      if (i < 2) keepers.push(c.body['wallet']!);
    }
    const last = await t.register((await t.issue()).token, passkey());
    expect((await t.call('/owner/claim', { code: last.body['code'] })).status).toBe(503);
    const prune = async (signer = t.crow, keep = keepers, nonce = rnd(32).toString('base64url')) => {
      const expiresAt = t.registry.now() + 300;
      const body = { agent: signer.address, vault: VAULT_A, keep, nonce, expiresAt, signature: await signer.signMessage({ message: pruneMessage(VAULT_A, keep, nonce, expiresAt) }) };
      return { r: await t.call('/owner/passkeys/prune', body), replay: () => t.call('/owner/passkeys/prune', body) };
    };
    await expect(prune(privateKeyToAccount(generatePrivateKey()))).rejects.toThrow(/holds no budget/);
    const first = await prune();
    expect(first.r.body['removed']).toBe(18);
    await expect(first.replay()).rejects.toThrow(/used already/);
    expect((await t.call('/owner/claim', { code: last.body['code'] })).status).toBe(200);
    expect(OWNERS_FULL).toContain('owner.sh prune-passkeys /srv/crow/agents/owner');
  });

  it('attack.register-name-grind: the name depends on the code as well as the wallet, so a name learned earlier is refused for a new code', async () => {
    const t = make();
    const pk = passkey();
    const a = await t.register((await t.issue()).token, pk);
    const aClaim = await t.call('/owner/claim', { code: a.body['code'] });
    const b = await t.register((await t.issue()).token, pk, { existing: true });
    expect(b.status).toBe(201);
    expect(b.body['passkeyName']).not.toBe(a.body['passkeyName']);
    expect(passkeyName(aClaim.body['wallet']!, b.body['code']!)).toBe(b.body['passkeyName']);
    expect(passkeyName(aClaim.body['wallet']!, b.body['code']!)).not.toBe(a.body['passkeyName']);
  });

  it('attack.register-unknown-code: an unknown, mistyped or empty code reads nothing', async () => {
    const t = make();
    for (const code of ['brave otter paints golden lanterns', 'not five words', '', 42, null]) {
      expect(await t.call('/owner/claim', { code })).toEqual({ status: 404, body: { type: 'not_found', detail: UNKNOWN_CODE } });
    }
  });

  it('attack.register-expired-code: a code read after its 30 minutes reads nothing, and is gone', async () => {
    let now = 1_000_000;
    const t = make({ now: () => now });
    const r = await t.register((await t.issue()).token, passkey());
    now += REGISTRATION_LIFE_S;
    expect((await t.call('/owner/claim', { code: r.body['code'] })).status).toBe(404);
    now -= REGISTRATION_LIFE_S;
    expect((await t.call('/owner/claim', { code: r.body['code'] })).status).toBe(404);
  });

  it("attack.register-someone-elses-code: a code works once, so a stranger who reads it after the deploy gets nothing", async () => {
    const t = make();
    const r = await t.register((await t.issue()).token, passkey());
    expect((await t.call('/owner/claim', { code: r.body['code']!.split(' ').join('-') })).status).toBe(200);
    expect((await t.call('/owner/claim', { code: r.body['code'] }, '198.51.100.9')).status).toBe(404);
  });

  it('attack.register-guessing: claims have their own limiter: 20 misses stop a visitor, 500 in all stop every visitor, and misses elsewhere do not count', async () => {
    const shared = new LookupLimiter();
    for (let i = 0; i < 25; i++) for (let j = 0; j < 20; j++) shared.miss(`10.9.${i}.${j}`);
    const t = make();
    const r = await t.register((await t.issue()).token, passkey());
    for (let i = 0; i < 20; i++) await t.call('/owner/claim', { code: 'brave otter paints golden lanterns' });
    await expect(t.call('/owner/claim', { code: r.body['code'] })).rejects.toThrow(/Too many unknown codes from here/);
    for (let i = 0; i < 25; i++) for (let j = 0; j < 20; j++) await t.call('/owner/claim', { code: 'brave otter paints golden lanterns' }, `10.0.${i}.${j}`).catch(() => {});
    await expect(t.call('/owner/claim', { code: r.body['code'] }, '192.0.2.200')).rejects.toThrow(/Too many unknown codes are being tried/);
    const fresh = make();
    const r2 = await fresh.register((await fresh.issue()).token, passkey());
    expect((await fresh.call('/owner/claim', { code: r2.body['code'] }, '192.0.2.201')).status).toBe(200);
  });

  it('attack.setup-other-passkey: a setup for the registered owner takes only a claimed passkey, never a new one', async () => {
    const t = make();
    const pk = passkey();
    expect(() => keyForSetup(t.registry, { publicKey: pk.spki }, true)).toThrow(SETUP_NEEDS_REGISTERED);
    const r = await t.register((await t.issue()).token, pk);
    expect(() => keyForSetup(t.registry, { credentialId: pk.id }, true)).toThrow(NOT_REGISTERED_FOR_SETUP);
    await t.call('/owner/claim', { code: r.body['code'] });
    expect(keyForSetup(t.registry, { credentialId: pk.id }, true).x).toBeTypeOf('bigint');
    expect(keyForSetup(t.registry, { publicKey: pk.spki }, false).x).toBeTypeOf('bigint');
    expect(checkRequest(new URLSearchParams([['total', '100'], ['agent', `0x${'22'.repeat(20)}`], ['owner', 'registered']])).request.registered).toBe(true);
    expect(() => checkRequest(new URLSearchParams([['total', '100'], ['agent', `0x${'22'.repeat(20)}`], ['owner', 'me']]))).toThrow(/owner= takes only/);
  });

  it('the register page and its messages show no address, hash or chain word, and say the name travels apart from the code', () => {
    const view = REQUEST_PAGE.slice(REQUEST_PAGE.indexOf('function register(){'), REQUEST_PAGE.indexOf('\nasync function start(){'));
    expect(view.length).toBeGreaterThan(500);
    const shown = [...view.matchAll(/'([^'\n]{12,})'/g)].map((m) => m[1]!).filter((x) => / /.test(x));
    expect(shown.length).toBeGreaterThan(5);
    for (const x of shown) expect(x, x).not.toMatch(CHAIN_WORDS);
    expect(view).toContain('If you run the deploy yourself, the normal case');
    expect(view).toContain('Never send both in the same message');
    for (const m of [UNKNOWN_CODE, NO_TOKEN, NOT_SIGNED, UNKNOWN_PASSKEY]) expect(m).not.toMatch(CHAIN_WORDS);
  });

  it("attack.fund-passkey: Crow's add-funds link needs the passkey registered as the vault's owner, signing a fresh challenge for that link", async () => {
    let now = 1_800_000_000;
    const t = make({ now: () => now });
    const owner = passkey();
    const { token } = await t.issue();
    const code = (await t.register(token, owner)).body['code']!;
    const wallet = (await t.call('/owner/claim', { code })).body['wallet']! as `0x${string}`;
    const other = passkey();
    const { token: token2 } = await t.issue();
    const code2 = (await t.register(token2, other)).body['code']!;
    await t.call('/owner/claim', { code: code2 });
    const CROW = `0x${'c0'.repeat(20)}`;
    const STRANGER = `0x${'5a'.repeat(20)}`;
    const gate = new FundGate({ registry: t.registry, isVault: async (v) => v.toLowerCase() !== `0x${'00'.repeat(20)}`, principalOf: async (v) => (v.toLowerCase() === CROW ? wallet : v.toLowerCase() === STRANGER ? `0x${'99'.repeat(20)}` : (() => { throw new Error('not a vault'); })()) as `0x${string}` });
    expect(await gate.ownerOf(CROW)).toBe(wallet.toLowerCase());
    expect(await gate.ownerOf(STRANGER)).toBeNull();
    expect(await gate.ownerOf(`0x${'00'.repeat(20)}`)).toBeNull();
    const pay = (challenge: string, pk = owner, o: { origin?: string } = {}) => ({ challenge, credentialId: pk.id, ...pk.assert(challenge, o) });
    const ch = gate.challenge('brave-otter');
    await expect(gate.approve(pay(ch), 'brave-otter', wallet, ORIGIN)).resolves.toBeUndefined();
    await expect(gate.approve(pay(ch), 'brave-otter', wallet, ORIGIN)).rejects.toThrow(FUND_STALE);
    await expect(gate.approve(pay(gate.challenge('calm-heron')), 'brave-otter', wallet, ORIGIN)).rejects.toThrow(FUND_STALE);
    await expect(gate.approve(pay(gate.challenge('brave-otter'), other), 'brave-otter', wallet, ORIGIN)).rejects.toThrow(NOT_OWNER_PASSKEY);
    await expect(gate.approve(pay(gate.challenge('brave-otter'), passkey()), 'brave-otter', wallet, ORIGIN)).rejects.toThrow(NOT_OWNER_PASSKEY);
    await expect(gate.approve(pay(gate.challenge('brave-otter'), owner, { origin: 'https://evil.example' }), 'brave-otter', wallet, ORIGIN)).rejects.toThrow(FUND_NOT_SIGNED);
    const c3 = gate.challenge('brave-otter');
    await expect(gate.approve({ ...pay(c3), signature: owner.assert('other')['signature'] }, 'brave-otter', wallet, ORIGIN)).rejects.toThrow(FUND_NOT_SIGNED);
    const late = gate.challenge('brave-otter');
    now += 301;
    await expect(gate.approve(pay(late), 'brave-otter', wallet, ORIGIN)).rejects.toThrow(FUND_STALE);
    expect([UNSIGNED_FUND, NOT_OWNER_PASSKEY, FUND_NOT_SIGNED, FUND_STALE, OWNER_UNREAD, NOT_FUND_CODE, FUND_MISMATCH].join(' ')).not.toMatch(CHAIN_WORDS);

    const requests: Record<string, string> = { 'brave-otter': `action=fund&vault=${CROW}&usd=1044`, 'calm-heron': `action=pause&vault=${CROW}&grant=1`, 'quiet-fox': `action=fund&vault=${STRANGER}&usd=5` };
    const book = { usable: (c: string) => { if (!requests[c]) throw new RangeError('This code is not known.'); return { code: c, query: requests[c]! }; } };
    const checkout = (input: Record<string, unknown>, g = gate) => gateCheckout(g, book, input, ORIGIN);
    await expect(checkout({ vault: CROW, usd: '1044' })).rejects.toThrow(UNSIGNED_FUND);
    await expect(checkout({ vault: CROW, usd: '1044', code: 'calm-heron' })).rejects.toThrow(NOT_FUND_CODE);
    await expect(checkout({ vault: STRANGER, usd: '5', code: 'calm-heron' })).rejects.toThrow(NOT_FUND_CODE);
    await expect(checkout({ vault: CROW, usd: '9999', code: 'brave-otter', ...pay(gate.challenge('brave-otter')) })).rejects.toThrow(FUND_MISMATCH);
    await expect(checkout({ vault: CROW, usd: '1044', code: 'brave-otter' })).rejects.toThrow(FUND_STALE);
    await expect(checkout({ vault: CROW, usd: '1044', code: 'brave-otter', ...pay(gate.challenge('brave-otter')) })).resolves.toBe('brave-otter');
    await expect(checkout({ vault: STRANGER, usd: '5' })).resolves.toBeNull();
    await expect(checkout({ vault: STRANGER, usd: '5', code: 'quiet-fox' })).resolves.toBe('quiet-fox');
    const ticket = gate.ticket(CROW, '2000');
    await expect(checkout({ vault: CROW, usd: '2001', ticket })).rejects.toThrow(UNSIGNED_FUND);
    const ticket2 = gate.ticket(CROW, '2000');
    await expect(checkout({ vault: CROW, usd: '2000', ticket: ticket2 })).resolves.toBeNull();
    await expect(checkout({ vault: CROW, usd: '2000', ticket: ticket2 })).rejects.toThrow(UNSIGNED_FUND);
    const down = new FundGate({ registry: t.registry, isVault: async () => true, principalOf: async () => { throw new Error('rpc timeout'); } });
    await expect(checkout({ vault: CROW, usd: '1044' }, down)).rejects.toThrow(OWNER_UNREAD);
    await expect(checkout({ vault: CROW, usd: '1044', code: 'brave-otter', ...pay(down.challenge('brave-otter')) }, down)).rejects.toThrow(OWNER_UNREAD);
    const vaultDown = new FundGate({ registry: t.registry, isVault: async () => { throw new Error('rpc timeout'); }, principalOf: async () => wallet });
    await expect(checkout({ vault: CROW, usd: '1044' }, vaultDown)).rejects.toThrow(OWNER_UNREAD);
  });
});

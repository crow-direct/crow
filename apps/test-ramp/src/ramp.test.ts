import { createHash, createHmac, generateKeyPairSync, sign, verify } from 'node:crypto';
import { Script } from 'node:vm';
import { decodeAbiParameters } from 'viem';
import { describe, expect, it, vi } from 'vitest';
import { chainGuard, envGuards } from './guards.ts';
import { baseUnitsToUsd, centsToBaseUnits, usdToCents } from './money.ts';
import { fulfil, refundable, startCheckout, type Chain, type RampDeps } from './ramp.ts';
import { memoryStore } from './store.ts';
import { completedSession, verifyWebhook } from './stripe.ts';
import { challengeOf, lowS, P256_N, publicKeyFromSpki, wrapSignature } from './webauthn.ts';
import { agentNameOf, checkLink, checkRequest, knownSellers, lookOf, sellerLabel } from './request.ts';
import { agentsTxt } from './agents.ts';
import { friendly } from './messages.ts';
import { LookupLimiter, makeCode, normalizeCode, RequestBook, requestMessage, showCode } from './codes.ts';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { cleanLabel, defaultLabel } from './labels.ts';
import { HOME_PAGE } from './home-page.ts';
import { homeAt } from './pages.ts';
import { REQUEST_PAGE } from './request-page.ts';
import { health } from './app.ts';
import { PINNED_CHAIN } from './pins.ts';
import { connectOwner } from './owner.ts';

describe('passkey names', () => {
  it('names a new passkey with the local date and time, so two made a minute apart differ', () => {
    expect(defaultLabel('Crow owner', new Date(2026, 11, 9, 15, 40))).toBe('Crow owner · 9 Dec 2026, 15:40');
    expect(defaultLabel('Crow owner', new Date(2026, 11, 9, 15, 41))).toBe('Crow owner · 9 Dec 2026, 15:41');
    expect(defaultLabel('Procurement', new Date(2027, 0, 1, 7, 5))).toBe('Procurement · 1 Jan 2027, 07:05');
  });

  it.each([
    ['a name as typed', "Rafa's laptop", "Rafa's laptop"],
    ['control and direction characters', 'Rafa\u0000‮ laptop\n', 'Rafa laptop'],
    ['hidden variation selectors', 'Rafa️\u{E0101}\u{E0102} laptop', 'Rafa laptop'],
    ['only spaces', '   ', 'Crow owner'],
    ['not text', 42, 'Crow owner'],
    ['a name past 64 bytes', 'é'.repeat(40), 'é'.repeat(32)],
    ['the default with its middle dot', 'Crow owner · 9 Dec 2026, 15:40', 'Crow owner · 9 Dec 2026, 15:40'],
  ])('cleans %s', (_name, input, want) => {
    expect(cleanLabel(input, 'Crow owner')).toBe(want);
    expect(new TextEncoder().encode(cleanLabel(input, 'Crow owner')).length).toBeLessThanOrEqual(64);
  });

  it('puts the same two functions in the page, and the page script still parses', () => {
    const script = REQUEST_PAGE.slice(REQUEST_PAGE.indexOf('<script>') + 8, REQUEST_PAGE.lastIndexOf('</script>'));
    expect(() => new Script(script)).not.toThrow();
    expect(script).toContain(`const cleanLabel=${cleanLabel.toString()};\nconst defaultLabel=${defaultLabel.toString()};\n`);
    expect(script).toContain('name:label,displayName:label');
    expect(script).toContain("defaultLabel('Crow owner',new Date())");
  });

  it('draws both pages without a file the content security policy blocks, and fills in the origin', () => {
    const home = homeAt({ home: HOME_PAGE, request: REQUEST_PAGE }, 'https://approve.crow.direct');
    expect(home).toContain('Read https://approve.crow.direct/agents.txt and set up');
    for (const page of [home, REQUEST_PAGE]) {
      expect(page).not.toMatch(/<(?:img|link)\b|\ssrc=|@font-face|@import|\{\{/);
      expect(page).not.toMatch(/class="[^"]*\bck-(?:mark|word)\b/);
    }
  });
});

const VAULT = '0x1111111111111111111111111111111111111111';
const OTHER = '0x2222222222222222222222222222222222222222';
const okEnv = { STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x', RAMP_RPC_URL: 'http://127.0.0.1:8545', RAMP_GAS_KEY: '0x01' };

function fakeChain(vaults: string[] = [VAULT]) {
  const mints: Array<[string, bigint]> = [];
  const chain: Chain = {
    isFundableVault: async (v) => vaults.includes(v),
    mint: async (v, n) => {
      mints.push([v, n]);
      return `0x${'ab'.repeat(32)}`;
    },
  };
  return { chain, mints };
}

function deps(chain: Chain): RampDeps {
  return { chain, store: memoryStore(), openCheckout: async () => ({ id: 'cs_test_1', url: 'https://checkout.stripe.com/c/pay/cs_test_1' }) };
}

function event(over: Record<string, unknown> = {}, livemode = false) {
  return {
    type: 'checkout.session.completed',
    livemode,
    data: { object: { id: 'cs_test_1', livemode, payment_status: 'paid', currency: 'usd', amount_total: 2500, metadata: { vault: VAULT }, ...over } },
  };
}

describe('test-money guards', () => {
  it.each([
    [{ ...okEnv, STRIPE_SECRET_KEY: 'sk_live_x' }, /test secret key/],
    [{ ...okEnv, STRIPE_SECRET_KEY: 'rk_test_x' }, /test secret key/],
    [{ ...okEnv, STRIPE_WEBHOOK_SECRET: 'nope' }, /webhook secret/],
    [{ ...okEnv, STRIPE_PUBLISHABLE_KEY: 'pk_live_x' }, /live Stripe key/],
    [{ ...okEnv, RAMP_GAS_KEY: undefined }, /RAMP_GAS_KEY is not set/],
  ])('refuses to start with a bad environment %#', (env, msg) => {
    expect(() => envGuards(env)).toThrow(msg);
  });

  it('starts with test keys', () => {
    expect(() => envGuards(okEnv)).not.toThrow();
  });

  it.each([1, 10, 8453, 11155111, 0])('refuses chain ID %i', (id) => {
    expect(() => chainGuard(id)).toThrow(/no real money/);
  });

  it.each([84532, 31337])('accepts chain ID %i', (id) => {
    expect(() => chainGuard(id)).not.toThrow();
  });

  it('refuses an RPC on another chain than the pinned contracts', () => {
    expect(() => chainGuard(84532, 11155111)).toThrow(/pinned Crow Vault contracts are on chain 11155111/);
    expect(() => chainGuard(84532, 84532)).not.toThrow();
    expect(() => chainGuard(31337, 84532)).not.toThrow();
  });
});

describe('/health', () => {
  const rpc = (result: string | Error) => (async () => (result instanceof Error ? Promise.reject(result) : new Response(JSON.stringify({ result })))) as unknown as typeof fetch;
  const ALL = { STRIPE_SECRET_KEY: 'present', STRIPE_WEBHOOK_SECRET: 'present', RAMP_GAS_KEY: 'present' };
  it.each([
    ['the contracts on another chain', okEnv, rpc('0x14a34'), { status: 'degraded', commit: null, rpc: 'not the pinned chain', secrets: ALL, reason: `the RPC serves another chain than the Vault contracts this page is built for (${PINNED_CHAIN}), so the page does not start` }],
    ['all present', { ...okEnv, RAMP_FACTORY: `0x${'f1'.repeat(20)}`, BUILD_COMMIT: 'c'.repeat(40) }, rpc('0x14a34'), { status: 'operational', commit: 'c'.repeat(40), rpc: 'answers', secrets: ALL }],
    ['a secret missing', { ...okEnv, RAMP_FACTORY: `0x${'f1'.repeat(20)}`, STRIPE_WEBHOOK_SECRET: undefined }, rpc('0x7a69'), { status: 'degraded', commit: null, rpc: 'answers', secrets: { ...ALL, STRIPE_WEBHOOK_SECRET: 'missing' }, reason: 'STRIPE_WEBHOOK_SECRET is not set' }],
    ['the RPC silent', okEnv, rpc(new Error('timeout')), { status: 'degraded', commit: null, rpc: 'no answer', secrets: ALL, reason: 'the RPC does not answer' }],
    ['the RPC on mainnet', okEnv, rpc('0x1'), { status: 'degraded', commit: null, rpc: 'wrong chain', secrets: ALL, reason: 'the RPC serves a chain other than Base Sepolia' }],
    ['nothing set', {}, rpc('0x14a34'), { status: 'degraded', commit: null, rpc: 'not set', secrets: { STRIPE_SECRET_KEY: 'missing', STRIPE_WEBHOOK_SECRET: 'missing', RAMP_GAS_KEY: 'missing' }, reason: 'the RPC is not set; STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, RAMP_GAS_KEY are not set' }],
  ])('names the commit and reports the RPC and each secret by name only: %s', async (_, env, fetchImpl, want) => {
    const r = await health(env, fetchImpl);
    const body = await r.text();
    expect(r.status).toBe(200);
    expect(JSON.parse(body)).toEqual(want);
    for (const v of ['sk_test_x', 'whsec_x', '127.0.0.1']) expect(body).not.toContain(v);
  });
});

describe('money', () => {
  it('turns whole test dollars into tUSDC base units with integers only', () => {
    expect(centsToBaseUnits(usdToCents('25'))).toBe(25_000_000n);
  });

  it.each([
    [25_000_000n, '$25.00'],
    [2_500_000_000n, '$2,500.00'],
    [1_234_567_890_000n, '$1,234,567.89'],
  ])('shows %s base units as %s', (units, usd) => {
    expect(baseUnitsToUsd(units)).toBe(usd);
  });

  it.each(['0', '1.5', '-3', '', '01', 'ten'])('refuses %j', (usd) => {
    expect(() => usdToCents(usd)).toThrow(RangeError);
  });
});

describe('checkout', () => {
  it('refuses an address that is not a fundable vault', async () => {
    await expect(startCheckout(deps(fakeChain().chain), { vault: OTHER, usd: '25' })).rejects.toThrow(/not a Crow Vault/);
  });

  it('opens a Checkout Session for a vault', async () => {
    await expect(startCheckout(deps(fakeChain().chain), { vault: VAULT, usd: '25' })).resolves.toMatchObject({ id: 'cs_test_1' });
  });
});

describe('fulfil', () => {
  it('mints the paid amount into the vault once, however often Stripe retries', async () => {
    const { chain, mints } = fakeChain();
    const d = deps(chain);
    const first = await fulfil(d, completedSession(event()));
    const again = await fulfil(d, completedSession(event()));
    expect(first.outcome).toBe('minted');
    expect(again.outcome).toBe('replayed');
    expect(mints).toEqual([[VAULT, 25_000_000n]]);
  });

  it('refuses a live-mode event', async () => {
    const { chain, mints } = fakeChain();
    await expect(fulfil(deps(chain), completedSession(event({}, true)))).rejects.toThrow(/live-mode/);
    await expect(fulfil(deps(chain), completedSession(event({ livemode: undefined })))).rejects.toThrow(/live-mode/);
    expect(mints).toEqual([]);
  });

  it.each([
    [{ currency: 'eur' }, /currency/],
    [{ metadata: { vault: OTHER } }, /no longer a fundable/],
  ])('refuses a bad session %#', async (over, msg) => {
    const { chain, mints } = fakeChain();
    await expect(fulfil(deps(chain), completedSession(event(over)))).rejects.toThrow(msg);
    expect(mints).toEqual([]);
  });

  it('answers a session without a vault as ignored, so Stripe stops retrying, and mints nothing', async () => {
    const { chain, mints } = fakeChain();
    expect((await fulfil(deps(chain), completedSession(event({ metadata: {} })))).outcome).toBe('ignored');
    expect(mints).toEqual([]);
  });

  it('ignores other events', async () => {
    const { chain } = fakeChain();
    expect((await fulfil(deps(chain), completedSession({ type: 'charge.succeeded' }))).outcome).toBe('ignored');
  });

  it('holds a bank debit as pending, then mints once when Stripe says it succeeded', async () => {
    const { chain, mints } = fakeChain();
    const d = deps(chain);
    const pending = await fulfil(d, completedSession(event({ payment_status: 'unpaid', payment_intent: 'pi_test_1' })));
    expect(pending.outcome).toBe('pending');
    expect(mints).toEqual([]);
    const later = { ...event({ payment_intent: 'pi_test_1' }), type: 'checkout.session.async_payment_succeeded' };
    expect((await fulfil(d, completedSession(later))).outcome).toBe('minted');
    expect((await fulfil(d, completedSession(later))).outcome).toBe('replayed');
    expect(mints).toEqual([[VAULT, 25_000_000n]]);
    expect(refundable(d.store, VAULT, 25_000_000n)).toEqual({ session: 'cs_test_1', paymentIntent: 'pi_test_1' });
    expect(refundable(d.store, VAULT, 25_000_001n)).toBeNull();
  });

  it('records a failed bank debit and mints nothing', async () => {
    const { chain, mints } = fakeChain();
    const d = deps(chain);
    const failed = { ...event({ payment_status: 'unpaid' }), type: 'checkout.session.async_payment_failed' };
    const r = await fulfil(d, completedSession(failed));
    expect(r.outcome === 'pending' && r.record.state).toBe('failed');
    expect(mints).toEqual([]);
  });
});

describe('passkey signatures for the owner account', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' });
  const hash = `0x${'11'.repeat(32)}` as const;
  const authenticatorData = new Uint8Array([...new Uint8Array(32).fill(7), 0x05, 0, 0, 0, 1]);
  const clientDataJSON = JSON.stringify({ type: 'webauthn.get', challenge: challengeOf(hash), origin: 'http://localhost:8790', crossOrigin: false });
  const signed = new Uint8Array([...authenticatorData, ...createHash('sha256').update(clientDataJSON).digest()]);

  it('reads the passkey public key from its SPKI form', () => {
    const key = publicKeyFromSpki(new Uint8Array(publicKey.export({ format: 'der', type: 'spki' })));
    expect(key.x).toBe(BigInt(`0x${Buffer.from(jwk.x!, 'base64url').toString('hex')}`));
    expect(key.y).toBe(BigInt(`0x${Buffer.from(jwk.y!, 'base64url').toString('hex')}`));
  });

  it('wraps an assertion as the wallet expects, with a low s that still verifies', () => {
    const der = new Uint8Array(sign('sha256', signed, { key: privateKey, dsaEncoding: 'der' }));
    const wrapped = wrapSignature({ authenticatorData, clientDataJSON, signature: der }, hash);
    const [outer] = decodeAbiParameters([{ type: 'tuple', components: [{ name: 'ownerIndex', type: 'uint256' }, { name: 'signatureData', type: 'bytes' }] }], wrapped);
    expect(outer.ownerIndex).toBe(0n);
    const [auth] = decodeAbiParameters(
      [{ type: 'tuple', components: [{ name: 'authenticatorData', type: 'bytes' }, { name: 'clientDataJSON', type: 'string' }, { name: 'challengeIndex', type: 'uint256' }, { name: 'typeIndex', type: 'uint256' }, { name: 'r', type: 'uint256' }, { name: 's', type: 'uint256' }] }],
      outer.signatureData,
    );
    expect(auth.s <= P256_N / 2n).toBe(true);
    expect(clientDataJSON.slice(Number(auth.typeIndex), Number(auth.typeIndex) + 21)).toBe('"type":"webauthn.get"');
    expect(clientDataJSON.slice(Number(auth.challengeIndex)).startsWith(`"challenge":"${challengeOf(hash)}"`)).toBe(true);
    const p1363 = Buffer.from(auth.r.toString(16).padStart(64, '0') + auth.s.toString(16).padStart(64, '0'), 'hex');
    expect(verify('sha256', signed, { key: publicKey, dsaEncoding: 'ieee-p1363' }, p1363)).toBe(true);
  });

  it.each([
    ['a different request', { clientDataJSON: clientDataJSON.replace(challengeOf(hash), challengeOf(`0x${'22'.repeat(32)}`)) }, /different request/],
    ['a registration instead of an assertion', { clientDataJSON: clientDataJSON.replace('webauthn.get', 'webauthn.create') }, /not a webauthn.get/],
    ['no user presence', { authenticatorData: new Uint8Array([...new Uint8Array(32), 0x00, 0, 0, 0, 1]) }, /user presence/],
    ['a malformed signature', { signature: new Uint8Array([0x30, 0x02, 0x02, 0x00]) }, /DER/],
  ])('refuses %s', (_name, over, msg) => {
    const der = new Uint8Array(sign('sha256', signed, { key: privateKey, dsaEncoding: 'der' }));
    expect(() => wrapSignature({ authenticatorData, clientDataJSON, signature: der, ...over }, hash)).toThrow(msg);
  });

  it('turns a high s into its low twin', () => {
    expect(lowS(P256_N - 5n)).toBe(5n);
    expect(lowS(5n)).toBe(5n);
  });
});

describe('webhook signature', () => {
  const secret = 'whsec_test';
  const payload = JSON.stringify(event());
  const sign = (t: number, p = payload) => `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${p}`).digest('hex')}`;

  it('accepts a correctly signed event', () => {
    expect(verifyWebhook(payload, sign(1000), secret, 1000)).toEqual(event());
  });

  it.each([
    ['a tampered body', () => verifyWebhook(payload.replace('2500', '9999'), sign(1000), secret, 1000)],
    ['an old timestamp', () => verifyWebhook(payload, sign(1000), secret, 2000)],
    ['a missing header', () => verifyWebhook(payload, '', secret, 1000)],
  ])('refuses %s', (_name, run) => {
    expect(run).toThrow(/webhook/);
  });
});

describe('setup request links from an agent', () => {
  const AGENT = '0x3333333333333333333333333333333333333333';
  const q = (s: string) => checkRequest(new URLSearchParams(s.startsWith('agent=') || s.includes('&agent=') ? s : `agent=${AGENT}&${s}`));

  it('names the vault from vaultName=, or with four words from the agent key, the same every time', () => {
    expect(q('total=20&vaultName=Acme%20research%20budget').request.vaultName).toBe('Acme research budget');
    expect(q('total=20').request.vaultName).toBe(q('total=99').request.vaultName);
    expect(q('total=20').request.vaultName).not.toBe(q('agent=0x4444444444444444444444444444444444444444&total=20').request.vaultName);
    expect(q('total=20&vaultName=Crow%20official').request.vaultName).toMatch(/^[a-z]+ [a-z]+ [a-z]+ [a-z]+$/);
    expect(q(`total=20&vaultName=${'x'.repeat(60)}`).request.vaultName).toHaveLength(40);
  });

  it('names a seller only when the server checked all four addresses, and names an unknown one as a payee Crow has not checked', () => {
    const four = ['0x143688fa3886debfb55294a0d8ab12daf55ef4dc', '0x7c40a6762e59a3a14f9dd9d1a3a302cf54579647', '0x6d7cc8921fa0b40ea2bb8c0d10186141f18f3b44', '0x0cfd32d2708d46395f680ffb704d34790648d796'];
    knownSellers.set(four.join(','), { seller: "Crow's test seller (checked against crow.direct)", adjudicators: 'the judges who decide disputes that api.crow.direct names' });
    try {
      expect(sellerLabel(four.join(','))).toBe("Crow's test seller (checked against crow.direct), with the judges who decide disputes that api.crow.direct names");
      expect(sellerLabel(four.map((a) => a.toUpperCase().replace('0X', '0x')).join(', '))).toContain("Crow's test seller");
      const swapped = [four[0], four[1], four[2], '0x1111111111111111111111111111111111111111'].join(',');
      expect(sellerLabel(swapped)).toBe('a payee Crow has not checked, with judges Crow does not know');
    } finally {
      knownSellers.clear();
    }
  });

  it('shows each payee of a budget by name up front with no address, and every address in full below (crow#1019)', () => {
    const four = ['0x143688fa3886debfb55294a0d8ab12daf55ef4dc', '0x7c40a6762e59a3a14f9dd9d1a3a302cf54579647', '0x6d7cc8921fa0b40ea2bb8c0d10186141f18f3b44', '0x0cfd32d2708d46395f680ffb704d34790648d796'];
    const other = ['0x' + '66'.repeat(20), ...four.slice(1)];
    const strange = ['0x' + '66'.repeat(20), '0x' + 'bb'.repeat(20), '0x' + 'bc'.repeat(20), '0x' + 'bd'.repeat(20)];
    knownSellers.set(four.join(','), { seller: "Crow's test seller (checked against crow.direct)", adjudicators: 'the judges who decide disputes that api.crow.direct names' });
    try {
      const params = new URLSearchParams([['action', 'budget'], ['vault', '0x' + '33'.repeat(20)], ['agent', '0x' + '55'.repeat(20)], ['from', '7'], ...[four, other, strange].map((s): [string, string] => ['seller', s.join(',')]), ['seller', '0x' + 'ab'.repeat(32)]]);
      const c = checkLink(params);
      const sellers = c.summary.filter((t) => t.startsWith('• '));
      expect(sellers).toEqual([
        "• Crow's test seller (checked against crow.direct), with the judges who decide disputes that api.crow.direct names",
        '• a payee Crow has not checked, with the judges who decide disputes that api.crow.direct names',
        '• a payee Crow has not checked, with judges Crow does not know',
        '• a payee given only by a code: ask your agent who it is before you approve',
      ]);
      for (const t of sellers) expect(t).not.toMatch(/0x|adjudicator/);
      const below = c.summary.filter((t) => t.startsWith('In full: '));
      expect(below).toHaveLength(4);
      expect(below[0]).toBe(`In full: Crow's test seller (checked against crow.direct) is paid at ${four[0]}; disputes decided by ${four[1]}, backup ${four[2]}, appeals heard by ${four[3]}`);
      for (const a of [...other, ...strange, 'ab'.repeat(32)]) expect(below.join(' ')).toContain(a);
    } finally {
      knownSellers.clear();
    }
  });

  it('fills safe defaults from a total alone', () => {
    const c = q('total=2000');
    expect(c.request).toMatchObject({ org: '', agentName: '', total: '2000', perPurchase: '500', perDay: '1000', days: '30', fund: '2000', agent: AGENT });
    expect(c.warnings).toEqual([]);
    expect(c.summary[0]).toBe(`Create a Crow Vault named "${c.request.vaultName}": the account that holds the money, controlled only by you. Your passkey is saved under this name`);
    expect(c.request.vaultName).toMatch(/^[a-z]+ [a-z]+ [a-z]+ [a-z]+$/);
    expect(q('total=2000&org=Acme').summary[0]).toContain('for Acme');
    expect(c.summary[1]).toContain('key 0x3333…3333');
    expect(c.summary[2]).toContain('$500 per purchase and $1,000 per day');
  });

  it('keeps small budgets within themselves', () => {
    expect(q('total=200').request).toMatchObject({ perPurchase: '200', perDay: '200' });
  });

  it.each([
    ['total=2000&perPurchase=3000', /more than the whole budget/],
    ['total=2000&perPurchase=800&perDay=500', /no single purchase can reach it/],
    ['total=50000', /large/],
    ['total=2000&days=400', /more than a year/],
    ['total=2000&fund=500', /less than the \$2,000 budget/],
    ['total=2000&fund=5000', /more than twice the budget/],
  ])('warns, without refusing, for %s', (query, msg) => {
    expect(q(query).warnings.join(' ')).toMatch(msg);
  });

  it.each([
    ['perPurchase=500', /needs a total/],
    ['total=1.5', /whole number/],
    ['total=-3', /whole number/],
    ['agent=0x123&total=2000', /agent key address/],
  ])('refuses a malformed link %s', (query, msg) => {
    expect(() => q(query)).toThrow(msg);
  });

  it('refuses a link without the agent address, and says how to get one', () => {
    expect(() => checkRequest(new URLSearchParams('total=2000'))).toThrow(/create its own key and send only the address/);
  });

  it('strips markup and control characters from names', () => {
    expect(q('total=100&org=%3Cscript%3EAcme%0A').request.org).toBe('scriptAcme');
  });

  it('tells agents to ask first and send one link to this origin', () => {
    const t = agentsTxt('https://demo.example');
    expect(t).toContain('Propose the vault with the ready-made text');
    expect(t).toContain('Do not end your turn after sending the link. Run `node vault-buy.mjs wait` at once');
    expect(t).toContain("Tell me when you're done and I'll finish the purchase.");
    expect(t).toContain('https://demo.example/r?agent=');
    expect(t).toContain('Never print the key, paste it into chat');
    expect(t).toContain('TEST NETWORK ONLY');
  });
});

describe('agent links after setup', () => {
  const V = '0x4444444444444444444444444444444444444444';
  const L = (s: string) => checkLink(new URLSearchParams(s));

  it.each([
    [`action=fund&vault=${V}&usd=500`, 'fund', false],
    [`action=withdraw&vault=${V}&usd=300`, 'withdraw', true],
    [`action=limits&vault=${V}&grant=123&total=5000`, 'limits', true],
    [`action=pause&vault=${V}&grant=123`, 'pause', true],
    [`action=resume&vault=${V}&grant=123`, 'resume', true],
    [`action=status&vault=${V}&grant=123`, 'status', false],
  ])('reads %s as %s (passkey %s)', (query, action, passkey) => {
    const c = L(query);
    expect(c.action).toBe(action);
    expect(c.passkey).toBe(passkey);
    expect(c.vault).toBe(V);
  });

  it('keeps unmentioned limits and lists only the changes', () => {
    const c = L(`action=limits&vault=${V}&grant=123&total=5000`);
    expect(c.limits).toEqual({ total: '5000' });
    expect(c.summary.join(' ')).toContain('Total budget: $5,000');
    expect(c.summary.join(' ')).toContain("Limits you don't mention stay as they are");
  });

  it.each([
    [`action=fund&usd=500`, /vault address/],
    [`action=withdraw&vault=${V}`, /amount in whole dollars/],
    [`action=limits&vault=${V}&grant=123`, /changes nothing/],
    [`action=pause&vault=${V}`, /budget number/],
    [`action=explode&vault=${V}`, /Unknown action/],
  ])('refuses %s', (query, msg) => {
    expect(() => L(query)).toThrow(msg);
  });

  it('accepts a light personal touch but never a hard-to-read colour', () => {
    expect(lookOf(new URLSearchParams('greet=Morning%20Sam&accent=1f4e79'))).toEqual({ greet: 'Morning Sam', accent: '1f4e79' });
    expect(lookOf(new URLSearchParams('accent=ffff00'))).toEqual({});
    expect(lookOf(new URLSearchParams('greet=%3Cimg%20src%3Dx%3E'))).toEqual({ greet: 'img src=x' });
  });

  it('personalization never changes what is approved', () => {
    const plain = L(`action=withdraw&vault=${V}&usd=300`);
    const styled = L(`action=withdraw&vault=${V}&usd=300&greet=Hi&accent=1f4e79`);
    expect(styled.summary).toEqual(plain.summary);
    expect(styled.warnings).toEqual(plain.warnings);
    expect(styled.look).toEqual({ greet: 'Hi', accent: '1f4e79' });
  });

  it('tells agents how to act after setup and how to personalize', () => {
    const t = agentsTxt('https://demo.example');
    expect(t).toContain('GET https://demo.example/agent/<your address>');
    expect(t).toContain('action=pause');
    expect(t).toContain('What you cannot change');
    expect(t).toContain('### [Approve on Crow → approve.crow.direct](<the short url>)');
    expect(t).toContain('never put it in a code block');
    expect(t).toContain('One link per message');
  });
});

describe('sentence codes for signed agent requests', () => {
  const key = privateKeyToAccount(generatePrivateKey());
  const query = `agent=${key.address}&total=2000&fund=2500`;
  let now = 1_800_000_000;
  const book = () => new RequestBook(() => now);
  const signed = async (q: string, exp: number) => ({ query: q, agent: key.address, expiresAt: exp, signature: await key.signMessage({ message: requestMessage(q, exp) }) });

  it('makes five-word sentences and reads them back however they are typed', () => {
    const c = makeCode();
    expect(c.split('-')).toHaveLength(5);
    expect(normalizeCode(`  ${showCode(c).toUpperCase()} `)).toBe(c);
    expect(normalizeCode('brave otter paints lanterns')).toBeNull();
    expect(normalizeCode('brave otter paints golden lanterns')).toBe('brave-otter-paints-golden-lanterns');
    expect(normalizeCode('otter brave paints golden lanterns')).toBeNull();
  });

  it('opens a request signed by the agent, then works once', async () => {
    const b = book();
    const r = await b.open(await signed(query, now + 1800));
    expect(b.usable(showCode(r.code)).query).toBe(query);
    b.mark(r.code, 'approved');
    expect(() => b.usable(r.code)).toThrow(/already approved/);
  });

  it('keeps when a request was approved and the name of the passkey that approved it, and nothing for a cancel', async () => {
    const b = book();
    const r = await b.open(await signed(query, now + 1800));
    const c = await b.open(await signed(query, now + 1800));
    b.mark(r.code, 'approved', 'Crow owner · 9 Dec 2026, 15:40');
    b.mark(r.code, 'approved', 'a second name');
    b.mark(c.code, 'cancelled', 'ignored');
    expect(b.get(r.code)).toMatchObject({ state: 'approved', approvedAt: now, passkey: 'Crow owner · 9 Dec 2026, 15:40' });
    expect(b.get(c.code)).not.toHaveProperty('passkey');
    expect(b.get(c.code)).not.toHaveProperty('approvedAt');
  });

  it.each([
    ['a signature from another key', async () => ({ ...(await signed(query, now + 1800)), agent: privateKeyToAccount(generatePrivateKey()).address }), /does not match/],
    ['a changed request after signing', async () => ({ ...(await signed(query, now + 1800)), query: query.replace('2000', '9000') }), /does not match/],
    ['an expiry in the past', async () => signed(query, now - 1), /future time/],
    ['an expiry more than a day ahead', async () => signed(query, now + 2 * 86_400), /at most 24 hours/],
  ])('refuses %s', async (_name, make, msg) => {
    await expect(book().open(await make())).rejects.toThrow(msg);
  });

  it('expires and can be cancelled', async () => {
    const b = book();
    const r = await b.open(await signed(query, now + 60));
    const c = await b.open(await signed(query, now + 600));
    b.mark(c.code, 'cancelled');
    expect(() => b.usable(c.code)).toThrow(/cancelled/);
    now += 120;
    expect(() => b.usable(r.code)).toThrow(/expired/);
    now -= 120;
  });

  it('slows down anyone guessing sentences', () => {
    const l = new LookupLimiter(3, 60_000);
    for (let i = 0; i < 3; i++) { l.check('a', 1000); l.miss('a', 1000); }
    expect(() => l.check('a', 2000)).toThrow(/Too many unknown codes/);
    expect(() => l.check('b', 2000)).not.toThrow();
    expect(() => l.check('a', 70_000)).not.toThrow();
  });

  it('refuses an expired long link', () => {
    const q = `action=fund&vault=0x4444444444444444444444444444444444444444&usd=5`;
    expect(() => checkLink(new URLSearchParams(`${q}&expires=100`), 200)).toThrow(/expired/);
    expect(checkLink(new URLSearchParams(`${q}&expires=300`), 200).action).toBe('fund');
  });

  it('tells agents to sign requests and show the sentence', () => {
    const t = agentsTxt('https://demo.example');
    expect(t).toContain('POST');
    expect(t).toContain("node vault-buy.mjs request '<request text>'");
    expect(t).toContain('node vault-buy.mjs setup --total <dollars>');
    expect(t).not.toMatch(/npm install|node -e/);
    expect(t).toContain('Your code: `<the sentence>`');
    expect(t).toContain('my key starting `<first 6 characters>` and ending `<last 4>`');
    expect(t).toContain("This isn't what I asked for");
  });
});

describe('error messages people see', () => {
  it.each([
    ['insufficient funds for gas * price + value: have 9999615759989543 want 20000000000000000', /out of test gas/],
    ['the vault refused the change: 0x5fc2', /didn't accept this change/],
    ['Stripe refused /checkout/sessions: HTTP 400: payment_method_types', /payment page couldn't be opened/],
    ['fetch failed', /couldn't reach the test network/],
    ['TypeError: cannot read properties of undefined', /went wrong on Crow's side/],
  ])('turns %j into a calm sentence', (raw, msg) => {
    const out = friendly(new Error(raw));
    expect(out).toMatch(msg);
    expect(out).toContain('Nothing was approved, moved or charged.');
    expect(out).not.toMatch(/0x[0-9a-f]{4}|viem|gas \*|HTTP 400|undefined/i);
  });
});

describe('agent names', () => {
  it.each([
    ['Codex', 'Codex'],
    ['Claude, procurement', 'Claude, procurement'],
    ['  Codex   buyer ', 'Codex buyer'],
    ['A very long agent name that goes on and on', 'A very long agent name that go'],
    ['Crow Support', ''],
    ['Official Stripe agent', ''],
    ['Your Bank', ''],
    ['<b>Codex</b>', 'bCodex/b'],
    [null, ''],
  ])('turns %j into %j', (input, out) => {
    expect(agentNameOf(input)).toBe(out);
  });

  it('falls back to "your agent" in the summary when no usable name is given', () => {
    const c = checkRequest(new URLSearchParams('agent=0x3333333333333333333333333333333333333333&total=2000&agentName=Crow%20Support'));
    expect(c.request.agentName).toBe('');
    expect(c.summary[1]).toContain('Give the budget to your agent');
  });

  it('tells agents how to name themselves', () => {
    const t = agentsTxt('https://demo.example');
    expect(t).toContain('## Your name');
    expect(t).toContain('up to 30 characters');
  });

  it('tells agents how to buy, with the tool pinned by its SHA-256', () => {
    const sha = 'a'.repeat(64);
    const t = agentsTxt('https://demo.example', sha);
    expect(t).toContain('## Buy something with your budget');
    expect(t).toContain(`echo "${sha}  vault-buy.mjs.part" | shasum -a 256 -c`);
    expect(t).toContain('node vault-buy.mjs ready');
    expect(t).toContain("'{}' 2000000 https://crow.direct/agents/test-seller/protocols/defaults\n");
    expect(t).toContain('Go on only after a yes');
    expect(t).not.toContain('--pay');
  });

  it('ties a runner budget to its rules file and approved sellers', () => {
    const rules = `0x${'ab'.repeat(32)}`;
    const seller = ['0x' + '1'.repeat(40), '0x' + '2'.repeat(40), '0x' + '3'.repeat(40), '0x' + '4'.repeat(40)].join(',');
    const c = checkRequest(new URLSearchParams(`agent=0x${'5'.repeat(40)}&total=50&rules=${rules}&seller=${seller}&seller=${seller}`));
    expect(c.request.rules).toBe(rules);
    expect(c.request.sellers).toHaveLength(2);
    expect(c.summary.join(' ')).toContain('Only pay 2 approved sellers');
    expect(c.summary.join(' ')).toContain("rules file (0xabababab…)");
  });

  it.each([
    ['rules=0x1234', 'SHA-256'],
    [`seller=0x${'1'.repeat(40)},0x${'2'.repeat(40)}`, 'four addresses'],
    [Array.from({ length: 21 }, () => `seller=${Array(4).fill('0x' + '1'.repeat(40)).join(',')}`).join('&'), 'At most 20'],
  ])('refuses a malformed runner field: %s', (extra, message) => {
    expect(() => checkRequest(new URLSearchParams(`agent=0x${'5'.repeat(40)}&total=50&${extra}`))).toThrow(message);
  });

  it('builds a new-budget link for a changed rules file: same limits, sellers, close the old one', () => {
    const seller = ['0x' + '1'.repeat(40), '0x' + '2'.repeat(40), '0x' + '3'.repeat(40), '0x' + '4'.repeat(40)].join(',');
    const entry = `0x${'cd'.repeat(32)}`;
    const c = checkLink(new URLSearchParams(`action=budget&vault=0x${'6'.repeat(40)}&agent=0x${'7'.repeat(40)}&from=12&rules=0x${'ab'.repeat(32)}&seller=${seller}&seller=${entry}&close=1`));
    expect(c.passkey).toBe(true);
    expect(c.add).toEqual([seller, entry]);
    expect(c.from).toBe('12');
    expect(c.close).toBe(true);
    expect(c.summary.join(' ')).toContain('Same limits as the current budget');
    expect(c.summary.join(' ')).toContain('Close the old budget for good');
  });

  it.each([
    ['action=budget&vault=0x' + '6'.repeat(40) + '&from=1', 'new agent key'],
    ['action=budget&vault=0x' + '6'.repeat(40) + '&agent=0x' + '7'.repeat(40), 'needs the limits'],
    ['action=budget&vault=0x' + '6'.repeat(40) + '&agent=0x' + '7'.repeat(40) + '&total=50&close=1', 'close=1 needs from='],
    ['action=sellers&vault=0x' + '6'.repeat(40) + '&grant=3', 'changes nothing'],
    ['action=sellers&vault=0x' + '6'.repeat(40) + '&grant=3&add=0x12', 'four addresses'],
  ])('refuses a malformed owner-change link: %s', (q, message) => {
    expect(() => checkLink(new URLSearchParams(q))).toThrow(message);
  });

  it('builds a seller-list edit link', () => {
    const entry = `0x${'cd'.repeat(32)}`;
    const c = checkLink(new URLSearchParams(`action=sellers&vault=0x${'6'.repeat(40)}&grant=3&add=${entry}&remove=${entry}`));
    expect(c.add).toEqual([entry]);
    expect(c.remove).toEqual([entry]);
    expect(c.summary[0]).toContain('Let your agent pay a new seller');
  });

  it('says plainly when the buying tool is missing', () => {
    expect(agentsTxt('https://demo.example')).toContain('The buying tool is not on this server.');
  });
});

describe('vault-buy wait (T-718)', () => {
  it('stops with exit 3 and writes nothing when the principal cancels the setup request', async () => {
    const { createServer } = await import('node:http');
    const { spawn } = await import('node:child_process');
    const { copyFileSync, existsSync, mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/requests/amber-lion-pours-golden-umbrellas') return res.end(JSON.stringify({ state: 'cancelled' }));
      res.statusCode = 404;
      res.end('{}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    try {
      const dir = mkdtempSync(join(tmpdir(), 'crow-wait-'));
      copyFileSync(fileURLToPath(new URL('./vault-buy.mjs.txt', import.meta.url)), join(dir, 'vault-buy.mjs'));
      writeFileSync(join(dir, 'setup-request.json'), JSON.stringify({ code: 'amber-lion-pours-golden-umbrellas', expiresAt: Math.floor(Date.now() / 1000) + 600, agent: `0x${'12'.repeat(20)}` }));
      const r = await new Promise<{ code: number | null; out: string }>((resolve) => {
        const p = spawn(process.execPath, ['vault-buy.mjs', 'wait'], { cwd: dir, env: { PATH: process.env['PATH'] ?? '', HOME: dir, CROW_APPROVE: `http://127.0.0.1:${port}` } });
        let out = '';
        p.stdout.on('data', (d) => (out += d));
        p.stderr.on('data', (d) => (out += d));
        p.on('close', (code) => resolve({ code, out }));
      });
      expect(r.code, r.out).toBe(3);
      expect(r.out).toContain('the request is cancelled: nothing was set up');
      expect(existsSync(join(dir, 'buy.env'))).toBe(false);
    } finally {
      server.close();
    }
  }, 60_000);
});

describe('the vault search', () => {
  it('searches the last 300 blocks of an earlier run again, and saves how far it got', async () => {
    const asked: Array<[number, number]> = [];
    const head = 1_000_000;
    vi.stubGlobal('fetch', (async (_url: unknown, init: { body: string }) => {
      const { id, method, params } = JSON.parse(init.body) as { id: number; method: string; params: Array<{ fromBlock: string; toBlock: string }> };
      if (method === 'eth_getLogs') asked.push([Number(params[0]!.fromBlock), Number(params[0]!.toBlock)]);
      const result = method === 'eth_chainId' ? '0x7a69' : method === 'eth_getCode' ? '0x01' : method === 'eth_blockNumber' ? `0x${head.toString(16)}` : [];
      return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), { headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch);
    try {
      const at = `0x${'11'.repeat(20)}` as const;
      const saved: number[] = [];
      const open = (scanned?: number) => connectOwner({ rpcUrl: 'http://127.0.0.1:1', gasKey: `0x${'01'.repeat(32)}`, vaultFactory: at, token: at, topUpWei: 0n, factoryFromBlock: 900_000n, vaultIndex: { initial: [], save: () => {}, ...(scanned === undefined ? {} : { scanned }), saveScanned: (b) => void saved.push(b) } });
      await (await open()).findForAgent(at);
      expect(asked[0]![0]).toBe(900_000);
      expect(saved).toEqual([head]);
      asked.length = 0;
      await (await open(head)).findForAgent(at);
      expect(asked).toEqual([[head - 299, head]]);
      expect(saved).toEqual([head]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

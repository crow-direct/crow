import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { chainGuard, envGuards } from './guards.ts';
import { baseUnitsToUsd, centsToBaseUnits, usdToCents } from './money.ts';
import { fulfil, startCheckout, type Chain, type RampDeps } from './ramp.ts';
import { memoryStore } from './store.ts';
import { completedSession, verifyWebhook } from './stripe.ts';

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

  it.each([1, 10, 8453, 84532, 0])('refuses chain ID %i', (id) => {
    expect(() => chainGuard(id)).toThrow(/no real money/);
  });

  it.each([11155111, 31337])('accepts chain ID %i', (id) => {
    expect(() => chainGuard(id)).not.toThrow();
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
    [{ metadata: {} }, /no vault/],
    [{ metadata: { vault: OTHER } }, /no longer a fundable/],
  ])('refuses a bad session %#', async (over, msg) => {
    const { chain, mints } = fakeChain();
    await expect(fulfil(deps(chain), completedSession(event(over)))).rejects.toThrow(msg);
    expect(mints).toEqual([]);
  });

  it('ignores unpaid sessions and other events', async () => {
    const { chain } = fakeChain();
    expect((await fulfil(deps(chain), completedSession(event({ payment_status: 'unpaid' })))).outcome).toBe('ignored');
    expect((await fulfil(deps(chain), completedSession({ type: 'charge.succeeded' }))).outcome).toBe('ignored');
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

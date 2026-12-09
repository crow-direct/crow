import { randomBytes } from 'node:crypto';
import type { Address, Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it, vi } from 'vitest';
import type { Action, AgentVault } from './owner.ts';

const OLD = '0x00000000000000000000000000000000000000a1' as Address;
const STRANGER = '0x00000000000000000000000000000000000000b2' as Address;
const PRINCIPAL = '0x00000000000000000000000000000000000000c3' as Address;

const world = vi.hoisted(() => ({
  grants: new Map<string, { vault: string; grant: bigint; agent: string }>(),
  pending: new Map<string, { vault: Address; action: unknown; agent?: Address }>(),
}));

vi.mock('./chain.ts', () => ({ connectChain: async () => ({ isFundableVault: async () => true, mint: async () => `0x${'00'.repeat(32)}` }) }));

vi.mock('./owner.ts', () => ({
  connectOwner: async () => {
    const grantsOf = (vault: string) => [...world.grants.values()].filter((g) => g.vault.toLowerCase() === vault.toLowerCase());
    return {
      principalOf: async () => PRINCIPAL,
      holdsBudget: async (vault: string, agent: string) => grantsOf(vault).some((g) => g.agent.toLowerCase() === agent.toLowerCase()),
      prepare: async (_account: Address, vault: Address, action: Action) => {
        const hash = `0x${randomBytes(32).toString('hex')}`;
        const controller = action.kind === 'pause' ? grantsOf(vault).find((g) => g.grant === action.grant)?.agent : undefined;
        world.pending.set(hash, { vault, action, ...(controller ? { agent: controller as Address } : {}) });
        return { hash, display: [] };
      },
      submit: async (hash: Hex) => {
        const p = world.pending.get(hash)!;
        world.pending.delete(hash);
        return { tx: `0x${'ee'.repeat(32)}`, action: p.action, baseUnits: 0n, vault: p.vault, ...(p.agent ? { agent: p.agent } : {}) };
      },
      findForAgent: async (agent: string): Promise<AgentVault[]> => [...world.grants.values()].filter((g) => g.agent.toLowerCase() === agent.toLowerCase()).map((g) => ({
        vault: g.vault as Address, grant: g.grant.toString(), balance: 0n, total: 10_000_000n, spent: 0n, perPurchase: 1_000_000n, perDay: 2_000_000n, expiresAt: 4_000_000_000, paused: false, closed: false, paymentsOn: true,
      })),
      forget: () => {},
      allowGas: () => {},
      gasAllowed: () => false,
    };
  },
}));

const { createApp } = await import('./app.ts');
const { memoryStore } = await import('./store.ts');
const { requestMessage } = await import('./codes.ts');

type Who = { key: Hex; address: Address };
const agent = (): Who => {
  const key = generatePrivateKey();
  return { key, address: privateKeyToAccount(key).address };
};

async function boot(meta: Array<[string, { name?: string; by?: string }]>) {
  const env = { STRIPE_SECRET_KEY: 'sk_test_claim', STRIPE_WEBHOOK_SECRET: 'whsec_claim', RAMP_RPC_URL: 'http://127.0.0.1:1', RAMP_GAS_KEY: `0x${'11'.repeat(32)}`, RAMP_ORIGIN: 'https://approve.crow.direct' };
  const app = await createApp({ env, store: memoryStore(), vaultIndex: { initial: [], save: () => {} }, requests: { initial: [], save: () => {} }, vaultMeta: { initial: meta, save: () => {} } });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app(new Request(`https://approve.crow.direct${path}`, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), '198.51.100.9');
    return { status: res.status, json: (await res.json()) as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
  };
  const signed = async (who: Who, query: string) => {
    const expiresAt = Math.floor(Date.now() / 1000) + 1800;
    const signature = await privateKeyToAccount(who.key).signMessage({ message: requestMessage(query, expiresAt) });
    const r = await call('POST', '/requests', { query, agent: who.address, expiresAt, signature });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    return String(r.json['url']).split('/a/')[1]!;
  };
  const approve = async (input: { code: string } | { query: string }) => {
    const prepared = await call('POST', '/r/prepare-action', input);
    expect(prepared.status, JSON.stringify(prepared.json)).toBe(201);
    const b64 = (s: string) => Buffer.from(s).toString('base64url');
    const done = await call('POST', '/demo/submit', { hash: prepared.json['hash'], authenticatorData: b64('a'), clientDataJSON: b64('{}'), signature: b64('s') });
    expect(done.status, JSON.stringify(done.json)).toBe(200);
  };
  const mine = async (who: Who, vault: Address) => ((await call('GET', `/agent/${who.address}`)).json['vaults'] as Array<Record<string, unknown>>).find((v) => String(v['vault']).toLowerCase() === vault.toLowerCase())!;
  return { signed, approve, mine };
}

describe('crow#988: a returning agent claims the vault its person set up before vaults recorded who asked', () => {
  const rows: Array<{ name: string; claims: boolean; run: (a: Who, b: Who) => Promise<{ vault: Address; meta: Array<[string, { name?: string; by?: string }]>; act: (app: Awaited<ReturnType<typeof boot>>) => Promise<void> }> }> = [
    {
      name: 'a resume the agent signed for its own budget, approved by the vault\'s passkey, marks the old vault as requested by the agent',
      claims: true,
      run: async (a) => ({ vault: OLD, meta: [], act: async (app) => app.approve({ code: await app.signed(a, `action=resume&vault=${OLD}&grant=7`) }) }),
    },
    {
      name: 'a vault set up without a signed request (a meta record with no requester) is claimable the same way',
      claims: true,
      run: async (a) => ({ vault: OLD, meta: [[OLD.toLowerCase(), {}]], act: async (app) => app.approve({ code: await app.signed(a, `action=resume&vault=${OLD}&grant=7`) }) }),
    },
    {
      name: 'refused: the stranger who controls a vault with a budget for the agent approves a resume the agent never signed',
      claims: false,
      run: async () => ({ vault: STRANGER, meta: [], act: async (app) => app.approve({ query: `action=resume&vault=${STRANGER}&grant=9` }) }),
    },
    {
      name: 'refused: a vault already marked as another agent\'s stays theirs',
      claims: false,
      run: async (a, b) => ({ vault: OLD, meta: [[OLD.toLowerCase(), { name: 'Acme main', by: b.address.toLowerCase() }]], act: async (app) => app.approve({ code: await app.signed(a, `action=resume&vault=${OLD}&grant=7`) }) }),
    },
    {
      name: 'refused: the agent signs a resume for another agent\'s budget in the same vault',
      claims: false,
      run: async (a) => ({ vault: OLD, meta: [], act: async (app) => app.approve({ code: await app.signed(a, `action=resume&vault=${OLD}&grant=8`) }) }),
    },
    {
      name: 'refused: a pause is not a claim',
      claims: false,
      run: async (a) => ({ vault: OLD, meta: [], act: async (app) => app.approve({ code: await app.signed(a, `action=pause&vault=${OLD}&grant=7`) }) }),
    },
  ];

  for (const row of rows) {
    it(row.name, async () => {
      const a = agent();
      const b = agent();
      world.grants.clear();
      world.grants.set('old-a', { vault: OLD, grant: 7n, agent: a.address });
      world.grants.set('old-b', { vault: OLD, grant: 8n, agent: b.address });
      world.grants.set('stranger-a', { vault: STRANGER, grant: 9n, agent: a.address });
      const { vault, meta, act } = await row.run(a, b);
      const app = await boot(meta);
      expect((await app.mine(a, vault))['requestedByYou'], 'before').toBe(false);
      await act(app);
      expect((await app.mine(a, vault))['requestedByYou'], 'after').toBe(row.claims);
      const before = meta.find(([v]) => v === vault.toLowerCase())?.[1];
      if (before?.by) expect((await app.mine(b, vault))['requestedByYou'], 'the first requester keeps the vault').toBe(true);
    });
  }
});

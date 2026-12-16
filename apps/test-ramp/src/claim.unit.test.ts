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
  shared: new Set<string>(),
}));

vi.mock('./chain.ts', () => ({ connectChain: async () => ({ isFundableVault: async () => true, mint: async () => `0x${'00'.repeat(32)}` }) }));

vi.mock('./owner.ts', () => ({
  connectOwner: async () => {
    const grantsOf = (vault: string) => [...world.grants.values()].filter((g) => g.vault.toLowerCase() === vault.toLowerCase());
    return {
      principalOf: async () => PRINCIPAL,
      claimable: async () => world.shared.size === 0,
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
      actionOf: () => undefined,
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
  const open = async (who: Who, query: string, life = 1800) => {
    const expiresAt = Math.floor(Date.now() / 1000) + life;
    const signature = await privateKeyToAccount(who.key).signMessage({ message: requestMessage(query, expiresAt) });
    return call('POST', '/requests', { query, agent: who.address, expiresAt, signature });
  };
  const signed = async (who: Who, query: string, life?: number) => {
    const r = await open(who, query, life);
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    return String(r.json['url']).split('/a/')[1]!;
  };
  const malformed = async (who: Who, query: string) => {
    const r = await open(who, query);
    expect(r.status, JSON.stringify(r.json)).toBe(400);
  };
  const approve = async (input: { code: string } | { query: string }, between?: () => void) => {
    const prepared = await call('POST', '/r/prepare-action', input);
    expect(prepared.status, JSON.stringify(prepared.json)).toBe(201);
    between?.();
    const b64 = (s: string) => Buffer.from(s).toString('base64url');
    const done = await call('POST', '/demo/submit', { hash: prepared.json['hash'], authenticatorData: b64('a'), clientDataJSON: b64('{}'), signature: b64('s') });
    expect(done.status, JSON.stringify(done.json)).toBe(200);
  };
  const mine = async (who: Who, vault: Address) => ((await call('GET', `/agent/${who.address}`)).json['vaults'] as Array<Record<string, unknown>>).find((v) => String(v['vault']).toLowerCase() === vault.toLowerCase())!;
  return { signed, malformed, approve, mine };
}

describe('crow#988: a returning agent claims the vault its person set up before vaults recorded who asked', () => {
  const rows: Array<{ name: string; claims: boolean; shared?: boolean; run: (a: Who, b: Who) => Promise<{ vault: Address; meta: Array<[string, { name?: string; by?: string }]>; act: (app: Awaited<ReturnType<typeof boot>>) => Promise<void> }> }> = [
    {
      name: 'a claim the agent signed for its own budget, approved by the vault\'s only passkey, marks the old vault as requested by the agent',
      claims: true,
      run: async (a) => ({ vault: OLD, meta: [], act: async (app) => app.approve({ code: await app.signed(a, `action=claim&vault=${OLD}&grant=7`) }) }),
    },
    {
      name: 'a vault set up without a signed request (a meta record with no requester) is claimable the same way',
      claims: true,
      run: async (a) => ({ vault: OLD, meta: [[OLD.toLowerCase(), {}]], act: async (app) => app.approve({ code: await app.signed(a, `action=claim&vault=${OLD}&grant=7`) }) }),
    },
    {
      name: 'refused: a plain resume the agent signed, approved by the vault\'s only passkey, never claims (a counterparty paused the budget it gave the agent)',
      claims: false,
      run: async (a) => ({ vault: STRANGER, meta: [], act: async (app) => app.approve({ code: await app.signed(a, `action=resume&vault=${STRANGER}&grant=9`) }) }),
    },
    {
      name: 'refused: an intent field outside the action (action=resume&claim=1) never claims',
      claims: false,
      run: async (a) => ({ vault: OLD, meta: [], act: async (app) => app.approve({ code: await app.signed(a, `action=resume&vault=${OLD}&grant=7&claim=1`) }) }),
    },
    {
      name: 'refused: a claim with a wrong intent field (no budget number, or a misspelt action) is not opened',
      claims: false,
      run: async (a) => ({ vault: OLD, meta: [], act: async (app) => { await app.malformed(a, `action=claim&vault=${OLD}`); await app.malformed(a, `action=Claim&vault=${OLD}&grant=7`); } }),
    },
    {
      name: 'refused: a claim link the agent never signed, approved by the vault\'s owner on their own',
      claims: false,
      run: async () => ({ vault: STRANGER, meta: [], act: async (app) => app.approve({ query: `action=claim&vault=${STRANGER}&grant=9` }) }),
    },
    {
      name: 'refused: a vault already marked as another agent\'s stays theirs',
      claims: false,
      run: async (a, b) => ({ vault: OLD, meta: [[OLD.toLowerCase(), { name: 'Acme main', by: b.address.toLowerCase() }]], act: async (app) => app.approve({ code: await app.signed(a, `action=claim&vault=${OLD}&grant=7`) }) }),
    },
    {
      name: 'refused: the agent signs a claim for another agent\'s budget in the same vault',
      claims: false,
      run: async (a) => ({ vault: OLD, meta: [], act: async (app) => app.approve({ code: await app.signed(a, `action=claim&vault=${OLD}&grant=8`) }) }),
    },
    {
      name: 'refused: the person\'s passkey approves, but the vault\'s principal wallet also answers to a stranger\'s key',
      claims: false,
      shared: true,
      run: async (a) => ({ vault: OLD, meta: [], act: async (app) => app.approve({ code: await app.signed(a, `action=claim&vault=${OLD}&grant=7`) }) }),
    },
    {
      name: 'refused: the signed claim expired between the approval page and the passkey',
      claims: false,
      run: async (a) => ({ vault: OLD, meta: [], act: async (app) => {
        const code = await app.signed(a, `action=claim&vault=${OLD}&grant=7`, 60);
        const now = Date.now();
        try { await app.approve({ code }, () => vi.setSystemTime(now + 120_000)); } finally { vi.useRealTimers(); }
      } }),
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
      world.shared.clear();
      if (row.shared) world.shared.add(OLD);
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

describe('crow#988: a claim needs a vault the ramp set up for a wallet that answers to one passkey only', async () => {
  const { claimableVault } = await vi.importActual<typeof import('./owner.ts')>('./owner.ts');
  const KEY = `0x${'5a'.repeat(64)}` as Hex;
  const WALLET = '0x00000000000000000000000000000000000000d4' as Address;
  const VAULT = '0x00000000000000000000000000000000000000a7' as Address;
  const IMPL = '0x000100abaad02f1cfC8Bbe32bD5a564817339E72' as Address;
  const ZERO = '0x0000000000000000000000000000000000000000' as Address;
  const factory = async (owners: Hex[]) => (owners.length === 1 && owners[0] === KEY ? WALLET : ('0x00000000000000000000000000000000000000e5' as Address));
  const rows: Array<{ name: string; ok: boolean; principal?: Address; rampVault?: Address; pending?: Address; slot?: Hex | undefined; next?: bigint; owner?: Hex; fails?: boolean }> = [
    { name: 'a vault the ramp set up for the wallet the factory derives from its one passkey, with no owner added', ok: true },
    { name: 'refused: a child vault, or any vault the ramp did not set up for its principal, such as one handed over from a stranger', ok: false, rampVault: '0x00000000000000000000000000000000000000b8' },
    { name: 'refused: a handover of the vault to another principal is pending', ok: false, pending: '0x00000000000000000000000000000000000000c9' },
    { name: 'refused: the wallet was upgraded away from the factory\'s implementation', ok: false, slot: `0x${'00'.repeat(12)}${'66'.repeat(20)}` },
    { name: 'refused: the wallet has no code yet (no implementation slot)', ok: false, slot: undefined },
    { name: 'refused: a second owner was added, such as a stranger\'s key next to the person\'s passkey', ok: false, next: 2n },
    { name: 'refused: an account that reports the person\'s passkey but is not the factory\'s wallet for it', ok: false, principal: '0x00000000000000000000000000000000000000f6' },
    { name: 'refused: the only owner was removed', ok: false, owner: '0x' },
    { name: 'refused: the owner is an address, not a passkey', ok: false, owner: `0x${'00'.repeat(12)}${'ab'.repeat(20)}` },
    { name: 'refused: the chain read fails', ok: false, fails: true },
  ];
  for (const row of rows) {
    it(row.name, async () => {
      const principal = row.principal ?? WALLET;
      const ok = await claimableVault(VAULT, {
        principalOf: async () => principal,
        pendingPrincipalOf: async () => row.pending ?? ZERO,
        rampVaultFor: async (p) => (p === principal ? row.rampVault ?? VAULT : ZERO),
        implementationOf: async () => ('slot' in row ? row.slot : `0x${'00'.repeat(12)}${IMPL.slice(2).toLowerCase()}`),
        walletImplementation: async () => IMPL,
        nextOwnerIndex: async () => { if (row.fails) throw new Error('rpc down'); return row.next ?? 1n; },
        ownerAtIndex: async () => row.owner ?? KEY,
        walletOf: factory,
      });
      expect(ok).toBe(row.ok);
    });
  }
});

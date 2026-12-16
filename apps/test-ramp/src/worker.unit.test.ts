import { beforeEach, describe, expect, it, vi } from 'vitest';

const app = vi.hoisted(() => ({ next: null as number | null | Error, sweeps: 0, save: (() => undefined) as (code: string, p: unknown) => void }));
vi.mock('../dist/pages/home.html', () => ({ default: '' }));
vi.mock('../dist/pages/request.html', () => ({ default: '' }));
vi.mock('./vault-buy.mjs.txt', () => ({ default: '' }));
vi.mock('./app.ts', () => ({
  health: () => undefined,
  createApp: async (input: { payments: { save: typeof app.save } }) => {
    app.save = input.payments.save;
    return Object.assign(async () => new Response('ok'), { sendApproved: async () => { app.sweeps++; if (app.next instanceof Error) throw app.next; return app.next; } });
  },
}));

async function boot(kept: Record<string, unknown> = {}) {
  const { Ramp } = await import('./worker.ts');
  const data = new Map(Object.entries(kept));
  const at: { alarm: number | null } = { alarm: null };
  const storage = {
    get: async () => undefined, put: async (k: string, v: unknown) => void data.set(k, v), delete: async (k: string) => data.delete(k),
    list: async ({ prefix }: { prefix: string }) => new Map([...data].filter(([k]) => k.startsWith(prefix))),
    getAlarm: async () => at.alarm, setAlarm: async (t: number) => void (at.alarm = t),
  };
  const ramp = new Ramp({ storage, blockConcurrencyWhile: (fn: () => Promise<unknown>) => fn() } as never, {} as never);
  const fire = async () => { at.alarm = null; await ramp.alarm(); };
  return { ramp, at, fire };
}
const within = (t: number | null) => Math.round(((t ?? 0) - Date.now()) / 1000);

describe('approved payments go out with no page open', () => {
  beforeEach(() => { app.next = null; app.sweeps = 0; });

  it('an approval sets the alarm, and the alarm sets the next one until nothing is left', async () => {
    const { ramp, at, fire } = await boot();
    await ramp.fetch(new Request('https://a.test/'));
    expect(at.alarm).toBeNull();
    app.save('a-code', { deal: '0x1' });
    await vi.waitFor(() => expect(within(at.alarm)).toBe(20));
    app.next = 60_000;
    await fire();
    expect(within(at.alarm)).toBe(60);
    app.next = null;
    await fire();
    expect([at.alarm, app.sweeps]).toEqual([null, 2]);
  });

  it('a failed sweep is tried again, and a restart finds the stored approval', async () => {
    const { ramp, at, fire } = await boot({ 'payment:a-code': { deal: '0x1' } });
    await ramp.fetch(new Request('https://a.test/'));
    expect(within(at.alarm)).toBe(20);
    app.next = new Error('no network');
    await fire();
    expect(within(at.alarm)).toBeLessThanOrEqual(60);
    expect(at.alarm).not.toBeNull();
  });
});

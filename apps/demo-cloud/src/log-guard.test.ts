import nacl from 'tweetnacl';
import { generatePrivateKey } from 'viem/accounts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Agent } from '../../../examples/agent.ts';
import { serveTwoOrigins } from '../../../examples/two-origins.ts';
import { markerFake } from '@holdback/adjudicator';
import { MemoryStorage, PublicWorld, type PublicWorldOptions } from './index.js';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const TERMS_CANARY = 'termscanary7f3a9q';
const CHECK_CANARY = 'colcanary2b8x';
const DELIVERY_CANARY = 'workcanary5d1k4m';
const CANARIES = [TERMS_CANARY, CHECK_CANARY, DELIVERY_CANARY];

interface Captured {
  lines: string[];
  close(): Promise<void>;
}

const opened: Captured[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(opened.splice(0).map((c) => c.close()));
});

function capture(): { lines: string[]; options: Partial<PublicWorldOptions> } {
  const lines: string[] = [];
  const text = (args: unknown[]) => args.map((a) => (typeof a === 'string' ? a : a instanceof Error ? `${a.message}\n${a.stack ?? ''}` : JSON.stringify(a))).join(' ');
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void lines.push(`console.${level}: ${text(args)}`));
  return {
    lines,
    options: {
      telemetryLog: (level, line) => void lines.push(`telemetry.${level}: ${JSON.stringify(line)}`),
      onError: (e) => void lines.push(`onError: ${e.message}\n${e.stack ?? ''}`),
    },
  };
}

async function world(options: Partial<PublicWorldOptions>): Promise<{ urls: string[]; w: PublicWorld; later(): Promise<void> }> {
  let skew = 0;
  const w = await PublicWorld.open({ storage: new MemoryStorage(), env: {}, minWindowSec: 2, now: () => Date.now() + skew, ...options });
  const { urls, close } = await serveTwoOrigins(w, { tickMs: 100, keepContentLength: true });
  opened.push({ lines: [], close });
  return {
    urls,
    w,
    later: async () => {
      skew += 2 * 3_600_000;
      await w.flushTelemetry();
    },
  };
}

const agent = (urls: string[]) => new Agent(urls, generatePrivateKey(), nacl.randomBytes(32));

async function deal(urls: string[], { rubric, columns, work }: { rubric: boolean; columns: string[]; work: string }) {
  const index = ((await (await fetch(`${urls[0]}/`)).json()) as J).demo;
  const [buyer, seller] = [agent(urls), agent(urls)];
  for (const a of [buyer, seller]) await a.call('POST', '/v1/faucet', { address: a.address });
  const [primary, fallback, appeal] = index.adjudicators.map((a: J) => a.address);
  const offer = await seller.offer({
    disclosure: 'public',
    template: rubric ? 'default' : 'checks-only',
    clubId: index.clubId,
    seller: seller.address,
    buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey },
    adjudicators: { primary, fallback, appeal },
    price: { token: 'tUSD', amount: '30000000' },
    deliverable: { kind: 'dataset', description: `Order ${TERMS_CANARY}: the customer list`, format: 'text/csv' },
    checks: [{ id: 'cols', type: 'csv_columns_exact', required: true, columns }],
    ...(rubric
      ? { rubric: { passThreshold: 300, criteria: [{ id: 'fits', description: `Matches order ${TERMS_CANARY}.`, weight: 1, anchors: { '0': `Not ${TERMS_CANARY}`, '2': 'Partly', '4': 'Yes' } }] } }
      : {}),
    timing: { judgeWithinSec: 2, fallbackWithinSec: 2, appealWindowSec: 0, appealDecideSec: 2 },
  });
  await buyer.waitFor(offer.id, ['AcceptedByAdjudicator']);
  await buyer.agreeAndFund(offer.terms, 40_000_000n);
  await seller.deliver(offer.terms, new TextEncoder().encode(work));
  const state = await buyer.waitFor(offer.id, ['Released', 'Refunded', 'Escalated']);
  return { id: offer.id as string, state, buyer };
}

const leaks = (lines: readonly string[]) => lines.filter((l) => CANARIES.some((c) => l.includes(c)));

describe('no deal content reaches a log line (T-667 J)', () => {
  it('a checks-only deal whose check fails on a column named in the delivery logs no terms or delivery text', async () => {
    const { lines, options } = capture();
    const { urls, later } = await world(options);
    const r = await deal(urls, { rubric: false, columns: ['customer_id', 'email'], work: `customer_id,${CHECK_CANARY}\n1,${DELIVERY_CANARY}\n` });
    expect(r.state.escrowState).toBe('Refunded');
    const judgment = (await r.buyer.call('GET', `/v1/commitments/${r.id}/judgment`)) as J;
    expect(judgment.deterministic.find((c: J) => c.checkId === 'cols')?.passed).toBe(false);
    await later();
    expect(lines.some((l) => l.includes('"telemetry":"hour"'))).toBe(true);
    expect(leaks(lines)).toEqual([]);
  }, 60_000);

  it('a rubric deal whose judges fail with errors that quote the prompt escalates, ends by the default outcome, and logs no terms or delivery text', async () => {
    const { lines, options } = capture();
    const inner = markerFake();
    let calls = 0;
    const judgeProvider = {
      complete: async (req: Parameters<typeof inner.complete>[0]) => {
        calls++;
        if (calls % 2 === 1) return { kind: 'error' as const, transport: true, detail: `HTTP 400: ${req.user.slice(0, 4000)}` };
        if (calls % 3 === 0) throw new Error(`provider threw on ${req.user.slice(0, 4000)}`);
        return inner.complete(req);
      },
    };
    const { urls, later } = await world({ ...options, judgeProvider, liveCallsPerDay: 50 });
    const r = await deal(urls, { rubric: true, columns: ['customer_id', CHECK_CANARY], work: `customer_id,${CHECK_CANARY}\n1,${DELIVERY_CANARY}\n` });
    expect(r.state.escrowState).toBe('Escalated');
    const first = calls;
    expect(first).toBeGreaterThan(0);
    await new Promise((done) => setTimeout(done, Math.max(0, Date.parse(r.state.deadlines['appealDecideBy']!) - Date.now()) + 1_500));
    expect(calls).toBeGreaterThan(first);
    const appeal = (await r.buyer.call('GET', `/v1/commitments/${r.id}/judgment`)) as J;
    expect(appeal.aggregate.decision).toBe('escalate');
    expect(appeal.panel.members.some((m: J) => m.status === 'error')).toBe(true);
    await r.buyer.call('POST', `/v1/commitments/${r.id}/triggers/default`, {});
    expect(['Defaulted', 'Refunded']).toContain((await r.buyer.waitFor(r.id, ['Defaulted', 'Refunded', 'Released'])).escrowState);
    await later();
    expect(lines.some((l) => l.includes('"telemetry":"hour"'))).toBe(true);
    expect(leaks(lines)).toEqual([]);
  }, 90_000);

  it('a malformed body that carries content is refused without logging it', async () => {
    const { lines, options } = capture();
    const { urls, later } = await world(options);
    for (const u of urls) {
      const r = await fetch(`${u}/v1/commitments`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': 'k-1' }, body: `{"deliverable":{"description":"${TERMS_CANARY}"` });
      expect(r.status).toBeGreaterThanOrEqual(400);
      const d = await fetch(`${u}/v1/commitments/0x${'ab'.repeat(32)}/deliveries`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': 'k-2' }, body: JSON.stringify({ plaintext: DELIVERY_CANARY }) });
      expect(d.status).toBeGreaterThanOrEqual(400);
    }
    await later();
    expect(lines.some((l) => l.includes('"telemetry":"hour"'))).toBe(true);
    expect(leaks(lines)).toEqual([]);
  }, 30_000);
});

import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BUDGET, crowBuy, FORMS, keyFileIn, rig, type Rig } from './test-buyer-crash.ts';

let r: Rig;
beforeAll(async () => {
  r = await rig();
}, 60_000);
afterAll(() => r?.close());

const STATE_READ = '^GET /v1/commitments/0x[0-9a-f]{64}$';
const AGREE_SENT = /^POST \/v1\/commitments\/0x[0-9a-f]{64}\/agree /;
const RESUMES = FORMS.filter(([form]) => form.startsWith('resume'));

const approvedOnly = async (dir: string): Promise<string> => {
  const id = await r.offer(dir);
  const cut = await r.buy(dir, ['approve', 'deal-1', id, BUDGET], { at: STATE_READ, mode: 'before' });
  expect(cut.log.at(-1)).toMatch(/^killed before GET \/v1\/commitments\/0x[0-9a-f]{64}$/);
  const saved = JSON.parse(readFileSync(keyFileIn(dir), 'utf8'));
  expect(saved.approval.commitmentId).toBe(id);
  expect(Date.parse(saved.approval.expiresAt)).toBeGreaterThan(Date.now());
  expect([saved.checked, saved.pending, saved.paid, saved.closed]).toEqual([undefined, undefined, undefined, undefined]);
  return id;
};

describe('buy.mjs, killed once the approval is saved and before its first read of the deal', () => {
  it.each(RESUMES)('%s finds the approved purchase while the approval lasts, and funds it once', async (_form, args) => {
    const dir = crowBuy();
    try {
      const id = await approvedOnly(dir);
      const resumed = await r.buy(dir, args(id));
      expect(resumed.stderr).not.toMatch(/No open deal/);
      expect(resumed.code, resumed.stderr).toBe(0);
      expect(resumed.stderr).toContain(`finishing the purchase you approved: ${id}, `);
      expect(await r.fundings(id)).toHaveLength(1);
      expect(await r.settled(dir, id)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 240_000);

  it.each(['abandoned by its command', 'marked abandoned with its approval kept'] as const)('then %s: no resume lists or funds it', async (way) => {
    const dir = crowBuy();
    try {
      const id = await approvedOnly(dir);
      if (way === 'abandoned by its command') {
        const dropped = await r.buy(dir, ['abandon', 'deal-1', id]);
        expect(dropped.code, dropped.stderr).toBe(0);
        expect(dropped.stderr).toContain(`"abandoned":"${id}"`);
      } else {
        const saved = JSON.parse(readFileSync(keyFileIn(dir), 'utf8'));
        writeFileSync(keyFileIn(dir), `${JSON.stringify({ ...saved, closed: 'abandoned' }, null, 2)}\n`);
      }
      for (const [form, args] of RESUMES) {
        const resumed = await r.buy(dir, args(id));
        if (form === 'resume deal-1') expect(resumed.stderr, form).toMatch(/No open deal in deal-1/);
        expect(resumed.stderr, form).not.toContain(`"funded":"${id}"`);
        expect(resumed.log.filter((l) => AGREE_SENT.test(l)), form).toEqual([]);
        expect(resumed.stdout, form).toBe('');
        expect(await r.fundings(id), form).toEqual([]);
        expect(JSON.parse(readFileSync(keyFileIn(dir), 'utf8')).closed, form).toBe('abandoned');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 240_000);
});

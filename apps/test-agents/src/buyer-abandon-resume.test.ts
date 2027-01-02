import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BUDGET, crowBuy, FORMS, keyFileIn, rig, type Rig } from './test-buyer-crash.ts';

let r: Rig;
beforeAll(async () => {
  r = await rig();
}, 60_000);
afterAll(() => r?.close());

const FAUCET = '^POST /v1/faucet$';
const STATE_READ = '^GET /v1/commitments/0x[0-9a-f]{64}$';
const BALANCE_READ = '^GET /v1/balances/0x[0-9a-f]{40}$';
const PREPARE = '^POST /v1/prepare/agree-and-fund$';
const AGREE = '^POST /v1/commitments/0x[0-9a-f]{64}/agree$';
const AGREE_SENT = /^POST \/v1\/commitments\/0x[0-9a-f]{64}\/agree /;

type Row = { name: string; form: string; at: string; first: 'abandon' | 'funding'; stops?: 'before it finishes'; wallet?: 'apart' };
const HELD: Row[] = [
  { name: 'a folder resume held at its first read of the deal, before its offer check is saved', form: 'resume deal-1', at: STATE_READ, first: 'abandon', stops: 'before it finishes' },
  { name: 'an approve run again held at its first read of the deal, before its offer check is saved', form: 'approve again', at: STATE_READ, first: 'abandon' },
  { name: 'a folder resume held at its read of the balance, after its offer check is saved', form: 'resume deal-1', at: BALANCE_READ, first: 'abandon' },
  { name: 'a folder resume held at the funding it prepares', form: 'resume deal-1', at: PREPARE, first: 'abandon' },
  { name: 'a folder resume held at the agreement and funding it sends, after it is saved', form: 'resume deal-1', at: AGREE, first: 'funding' },
  { name: 'paid from a separate wallet, pay fund held at the funding it prepares', form: 'pay fund', at: PREPARE, first: 'abandon', wallet: 'apart' },
  { name: 'paid from a separate wallet, pay fund held at the agreement and funding it sends, after it is saved', form: 'pay fund', at: AGREE, first: 'funding', wallet: 'apart' },
];

describe('buy.mjs, abandon while another run of the same key store is finishing the purchase: the first of the two to be saved stands', () => {
  it.each(HELD.map((row) => [row.name, row.first, row] as const))('%s: the %s stands', async (_name, _first, row) => {
    const dir = crowBuy();
    const go = join(dir, 'go');
    const wallet = privateKeyToAccount(generatePrivateKey());
    const env = row.wallet === 'apart' ? { CROW_PAYMENT_ADDRESS: wallet.address } : {};
    try {
      const id = await r.offer(dir, env);
      let args: string[];
      if (row.wallet === 'apart') {
        const stopped = await r.buy(dir, ['approve', 'deal-1', id, BUDGET], {}, env);
        expect(stopped.code, stopped.stderr).toBe(4);
        const files = stopped.stderr.split('\n').flatMap((l) => { try { const x = JSON.parse(l); return x.sign ? [x] : []; } catch { return []; } });
        const sigs = await Promise.all(files.sort((a, b) => (a.sign.includes('.funding.') ? -1 : b.sign.includes('.funding.') ? 1 : 0)).map((f) => wallet.sign({ hash: f.digest as Hex })));
        args = ['pay', 'fund', 'deal-1', id, ...sigs];
      } else {
        const cut = await r.buy(dir, ['approve', 'deal-1', id, BUDGET], { at: FAUCET });
        expect(cut.log.at(-1)).toBe('killed after POST /v1/faucet');
        args = FORMS.find(([f]) => f === row.form)![1](id);
      }
      let ended = false;
      const finishing = r.buy(dir, args, { at: row.at, mode: 'slow', delayMs: 120_000, until: go }, env).finally(() => (ended = true));
      const waiting = (): boolean => readdirSync(dir).filter((f) => /^requests-\d+\.log$/.test(f)).some((f) => /^held (GET|POST) /m.test(readFileSync(join(dir, f), 'utf8')));
      for (let i = 0; !waiting(); i++) {
        if (ended || i > 1200) throw new Error(`the run never reached ${row.at}`);
        await new Promise((done) => setTimeout(done, 50));
      }
      const dropped = await r.buy(dir, ['abandon', 'deal-1', id], {}, env);
      if (row.first === 'funding') {
        expect(dropped.code, 'abandon after the funding is saved').not.toBe(0);
        expect(dropped.stderr).toContain(`an agreement and funding was sent for ${id}; it may still be funded until fundBy: follow it with resume`);
        writeFileSync(go, '');
        const funded = await finishing;
        expect(funded.code, funded.stderr).toBe(0);
        if (row.wallet === 'apart') expect((await r.buy(dir, ['resume', 'deal-1', id], {}, env)).code).toBe(0);
        expect(JSON.parse(readFileSync(keyFileIn(dir), 'utf8')).closed).toBeUndefined();
        expect(await r.settled(dir, id)).toBeNull();
        return;
      }
      expect(dropped.code, dropped.stderr).toBe(0);
      expect(dropped.stderr).toContain(`"abandoned":"${id}"`);
      expect(JSON.parse(readFileSync(keyFileIn(dir), 'utf8')).closed, 'the abandon is on disk when it is confirmed').toBe('abandoned');
      writeFileSync(go, '');
      const finished = await finishing;
      const state = (await (await fetch(`${r.world.urls[0]}/v1/commitments/${id}`)).json()).escrowState;
      expect(finished.log.filter((l) => AGREE_SENT.test(l)), `an agreement and funding was sent after the abandon was confirmed: ${finished.stderr}`).toEqual([]);
      expect(await r.fundings(id), `a hold was funded after the abandon was confirmed; the deal is ${state}`).toEqual([]);
      expect(state).toBe('AcceptedByAdjudicator');
      expect(JSON.parse(readFileSync(keyFileIn(dir), 'utf8')).closed, 'the record still says abandoned').toBe('abandoned');
      if (row.stops === 'before it finishes') {
        expect(finished.code, finished.stderr).toBe(0);
        expect(finished.stderr, 'the run says the deal was abandoned').toMatch(/"funded":false.*you abandoned it with this key/);
        expect(finished.stderr).not.toMatch(/finishing the purchase/);
      } else {
        expect(finished.code, finished.stderr).not.toBe(0);
        expect(finished.stderr, 'the run says the deal was abandoned').toContain(`${id} was abandoned while this run was finishing it: nothing is sent or paid`);
      }
      expect(finished.stdout).toBe('');
      for (const [form, again] of FORMS.filter(([f]) => f.startsWith('resume'))) {
        const after = await r.buy(dir, again(id), {}, env);
        expect(after.stderr, form).toMatch(form === 'resume deal-1' ? /No open deal in deal-1/ : /"funded":false.*you abandoned it with this key/);
        expect(after.log.filter((l) => /^POST /.test(l)), form).toEqual([]);
      }
      expect(await r.fundings(id)).toEqual([]);
    } finally {
      writeFileSync(go, '');
      await new Promise((done) => setTimeout(done, 200));
      rmSync(dir, { recursive: true, force: true });
    }
  }, 240_000);
});

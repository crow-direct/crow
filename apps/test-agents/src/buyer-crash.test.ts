import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BUDGET, crowBuy, FORMS, keyFileIn, rig, type Rig, type Run } from './test-buyer-crash.ts';
import { protocolsWork } from './protocols.ts';

let r: Rig;
beforeAll(async () => {
  r = await rig();
}, 60_000);
afterAll(() => r?.close());

const AGREE = '^POST /v1/commitments/0x[0-9a-f]{64}/agree$';
type Row = { name: string; at: string; mode?: 'kill' | 'drop' | 'before' | 'slow'; delayMs?: number; form: string; noGrant?: true; wallet?: 'apart'; old?: true; twice?: true; stale?: true; finishing?: true };
const REGRESSIONS: Row[] = [
  { name: 'killed once the agree and funding is accepted, then approved again', at: AGREE, form: 'approve again' },
  { name: 'killed once the agree and funding is accepted, then resumed by its key store', at: AGREE, form: 'resume deal-1' },
  { name: 'killed once the agree and funding is accepted, then resumed by its deal', at: AGREE, form: 'resume deal-1 <id>' },
  { name: 'killed before the agree and funding is sent, with the intent saved, then resumed by its key store', at: AGREE, mode: 'before', form: 'resume deal-1' },
  { name: 'killed before the agree and funding is sent, then approved again', at: AGREE, mode: 'before', form: 'approve again' },
  { name: 'killed once the faucet grants, then approved again', at: '^POST /v1/faucet$', form: 'approve again' },
  { name: 'the faucet answer lost, then approved again', at: '^POST /v1/faucet$', mode: 'drop', form: 'approve again' },
  { name: 'killed once the funding is prepared, then approved again: no second grant (crow#1371)', at: '^POST /v1/prepare/agree-and-fund$', form: 'approve again', noGrant: true },
  { name: 'the faucet answer lost: the same run asks again under the same key and finishes (crow#1371)', at: '^POST /v1/faucet$', mode: 'drop', form: 'itself' },
  { name: 'one operator answers the deal record 35 s late: the run exits 5 with the resume line, and resume, as slow, waits and saves it (crow#1375)', at: '^GET /v1/commitments/0x[0-9a-f]{64}/receipts$', mode: 'slow', delayMs: 35_000, form: 'resume deal-1' },
  { name: 'killed once the faucet grants, then resumed by its key store: resume finishes the approved purchase', at: '^POST /v1/faucet$', form: 'resume deal-1', finishing: true },
  { name: 'killed once the funding is prepared, then resumed by its deal: resume finishes the approved purchase', at: '^POST /v1/prepare/agree-and-fund$', form: 'resume deal-1 <id>', finishing: true },
  { name: 'killed once the faucet grants, then resumed twice at once: one funding', at: '^POST /v1/faucet$', form: 'resume deal-1', finishing: true, twice: true },
  { name: 'killed once the released key is read, before the work is saved, then resumed by its key store', at: '^GET /v1/commitments/0x[0-9a-f]{64}/key$', form: 'resume deal-1' },
  { name: 'killed once the work is read, with a part file of it and of the key file left, then resumed by its key store', at: '^GET /v1/ciphertext/', form: 'resume deal-1', stale: true },
  { name: 'killed while the deal record is read, then resumed by its key store', at: '^GET /v1/commitments/0x[0-9a-f]{64}/receipts$', form: 'resume deal-1' },
  { name: 'an old store (no intent saved) killed once the agree and funding is accepted, then resumed by its key store', at: AGREE, form: 'resume deal-1', old: true },
  { name: 'killed once the agree and funding is accepted, then resumed twice at once by its key store', at: AGREE, form: 'resume deal-1', twice: true },
  { name: 'paid from a separate wallet, killed once the agree and funding is accepted, then resumed by its key store', at: AGREE, form: 'resume deal-1', wallet: 'apart' },
  { name: 'paid from a separate wallet, killed once the agree and funding is accepted, then resumed by its deal', at: AGREE, form: 'resume deal-1 <id>', wallet: 'apart' },
  { name: 'paid from a separate wallet, killed once the agree and funding is accepted, then funded again with the same signatures', at: AGREE, form: 'pay fund again', wallet: 'apart' },
];

describe('buy.mjs, one honest deal', () => {
  it('ends Released with the exact file, a receipt signed by an operator, one funding and a record', async () => {
    const dir = crowBuy();
    try {
      const id = await r.offer(dir);
      const end = await r.buy(dir, ['approve', 'deal-1', id, BUDGET]);
      expect(end.code, end.stderr).toBe(0);
      expect(JSON.parse(end.stdout.trim().split('\n').pop()!)).toMatchObject({ commitmentId: id, outcome: 'Released', work: protocolsWork() });
      expect(await r.settled(dir, id)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

describe('buy.mjs, killed or cut off at a step, then run again: the deal ends with the exact work, its receipt, and one funding (Buyer P0)', () => {
  it('killed once the agree and funding is accepted, then resumed while the receipts are forged: pending, nothing sent again; then resumed with honest answers', async () => {
    const dir = crowBuy();
    try {
      const id = await r.offer(dir);
      await r.buy(dir, ['approve', 'deal-1', id, BUDGET], { at: AGREE });
      const forged = await r.buy(dir, ['resume', 'deal-1'], { forge: '^GET /v1/commitments/0x[0-9a-f]{64}/receipts$' });
      expect(forged.code, forged.stderr).toBe(5);
      expect(forged.stderr).toMatch(/"pending":"0x[0-9a-f]{64}".*no operator serves a receipt for its funding event signed by that operator's receipt signer/);
      expect(forged.log.filter((l) => /^POST /.test(l)), 'nothing is sent while the evidence does not add up').toEqual([]);
      const honest = await r.buy(dir, ['resume', 'deal-1']);
      expect(honest.code, honest.stderr).toBe(0);
      expect(await r.settled(dir, id)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 240_000);

  it('resume does not fund an approved purchase whose approval ended, or whose offer the operators now serve changed; abandon drops it, and nothing is paid', async () => {
    const FAUCET = '^POST /v1/faucet$';
    for (const way of ['ended', 'changed'] as const) {
      const dir = crowBuy();
      try {
        const id = await r.offer(dir);
        await r.buy(dir, ['approve', 'deal-1', id, BUDGET], { at: FAUCET });
        if (way === 'ended') {
          const saved = JSON.parse(readFileSync(keyFileIn(dir), 'utf8'));
          saved.approval.expiresAt = '2000-01-01T00:00:00.000Z';
          writeFileSync(keyFileIn(dir), `${JSON.stringify(saved, null, 2)}\n`);
        }
        const resumed = await r.buy(dir, ['resume', 'deal-1'], way === 'changed' ? { forge: '^GET /v1/commitments/0x[0-9a-f]{64}/terms$', swap: ['"clubId":"demo-club"', '"clubId":"demo-club-2"'] } : {});
        expect(resumed.code, resumed.stderr).toBe(0);
        expect(resumed.stderr).toMatch(way === 'ended' ? /"funded":false.*the approval ended at 2000-01-01/ : /"funded":false.*the offer the operators serve is not the approved one/);
        expect(resumed.stderr).not.toMatch(/finishing the purchase/);
        expect(resumed.log.filter((l) => /^POST .*\/agree /.test(l)), way).toEqual([]);
        const dropped = await r.buy(dir, ['abandon', 'deal-1', id]);
        expect(dropped.code, dropped.stderr).toBe(0);
        expect(dropped.stderr).toContain(`"abandoned":"${id}"`);
        const after = await r.buy(dir, ['resume', 'deal-1']);
        expect(after.stderr).toMatch(/No open deal in deal-1/);
        expect(await r.fundings(id), way).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 240_000);

  it('abandon refuses a purchase that is funded', async () => {
    const dir = crowBuy();
    try {
      const id = await r.offer(dir);
      await r.buy(dir, ['approve', 'deal-1', id, BUDGET], { at: AGREE });
      const dropped = await r.buy(dir, ['abandon', 'deal-1', id]);
      expect(dropped.code).not.toBe(0);
      expect(dropped.stderr).toContain('is funded: follow it with resume');
      const resumed = await r.buy(dir, ['resume', 'deal-1']);
      expect(resumed.code, resumed.stderr).toBe(0);
      expect(await r.settled(dir, id)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 240_000);

  it.each(REGRESSIONS)('$name', async (row) => {
    const dir = crowBuy();
    const wallet = privateKeyToAccount(generatePrivateKey());
    const env = row.wallet === 'apart' ? { CROW_PAYMENT_ADDRESS: wallet.address } : {};
    try {
      const id = await r.offer(dir, env);
      const crash = { at: row.at, mode: row.mode ?? 'kill', delayMs: row.delayMs ?? 0 } as const;
      let first: Run | undefined;
      let sigs: string[] = [];
      if (row.wallet === 'apart') {
        const stopped = await r.buy(dir, ['approve', 'deal-1', id, BUDGET], {}, env);
        expect(stopped.code, stopped.stderr).toBe(4);
        const files = stopped.stderr.split('\n').flatMap((l) => { try { const x = JSON.parse(l); return x.sign ? [x] : []; } catch { return []; } });
        sigs = await Promise.all(files.sort((a, b) => (a.sign.includes('.funding.') ? -1 : b.sign.includes('.funding.') ? 1 : 0)).map((f) => wallet.sign({ hash: f.digest as Hex })));
        await r.buy(dir, ['pay', 'fund', 'deal-1', id, ...sigs], crash, env);
      } else {
        first = await r.buy(dir, ['approve', 'deal-1', id, BUDGET], crash, env);
      }
      if (row.form === 'itself') {
        expect(first!.code, first!.stderr).toBe(0);
        const grants = first!.log.filter((l) => l.startsWith('POST /v1/faucet '));
        if (row.mode === 'drop') expect(new Set(grants.map((l) => l.split(' key=')[1])).size, grants.join('\n')).toBe(1);
        expect(await r.settled(dir, id)).toBeNull();
        expect(await r.fundings(id)).toHaveLength(1);
        return;
      }
      const keyFile = keyFileIn(dir);
      if (row.old) {
        const saved = JSON.parse(readFileSync(keyFile, 'utf8'));
        delete saved.pending;
        writeFileSync(keyFile, `${JSON.stringify(saved, null, 2)}\n`);
      }
      if (row.stale) {
        const files = join(dir, 'deal-1-files');
        mkdirSync(files, { recursive: true, mode: 0o700 });
        writeFileSync(join(files, `${id}.work.txt.part-zz`), protocolsWork().slice(0, 7));
        writeFileSync(`${keyFile}.99999.tmp`, '{"half":');
      }
      const args = row.form === 'pay fund again' ? ['pay', 'fund', 'deal-1', id, ...sigs] : FORMS.find(([f]) => f === row.form)![1](id);
      if (row.mode === 'slow') {
        expect(first!.code, first!.stderr).toBe(5);
        expect(first!.stderr).toMatch(new RegExp(`The deal record of ${id} is not saved yet\\..*To fetch the record, run: .*buy\\.mjs resume deal-1 ${id}`));
      }
      const runs = await Promise.all((row.twice ? [1, 2] : [1]).map(() => r.buy(dir, args, row.mode === 'slow' ? crash : {}, env)));
      for (const run of runs) expect(run.code, run.stderr).toBe(0);
      if (row.noGrant) expect(runs.flatMap((run) => run.log).filter((l) => l.startsWith('POST /v1/faucet '))).toEqual([]);
      if (row.finishing) expect(runs.map((run) => run.stderr).join('\n')).toMatch(new RegExp(`finishing the purchase you approved: ${id}, \\d+ base units of tUSD`));
      if (row.form === 'pay fund again') {
        const resumed = await r.buy(dir, ['resume', 'deal-1', id], {}, env);
        expect(resumed.code, resumed.stderr).toBe(0);
      }
      expect(await r.settled(dir, id), runs[0]!.stderr).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 240_000);
});

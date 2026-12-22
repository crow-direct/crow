import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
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
const STATE_READ = /^GET \/v1\/commitments\/0x[0-9a-f]{64}(?= |$)/;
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
        if (way === 'ended') expect((await r.buy(dir, ['resume', 'deal-1'])).stderr, 'an ended approval leaves the open deals').toMatch(/No open deal in deal-1/);
        const resumed = await r.buy(dir, way === 'ended' ? ['resume', 'deal-1', id] : ['resume', 'deal-1'], way === 'changed' ? { forge: '^GET /v1/commitments/0x[0-9a-f]{64}/terms$', swap: ['"clubId":"demo-club"', '"clubId":"demo-club-2"'] } : {});
        expect(resumed.code, resumed.stderr).toBe(0);
        expect(resumed.stderr).toMatch(way === 'ended' ? /"funded":false.*the approval ended at 2000-01-01T00:00:00.000Z, the earlier of fundBy and one hour after you approved/ : /"funded":false.*the offer the operators serve is not the approved one/);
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

  it('approve refuses a purchase this key abandoned: nothing is funded, and resume lists nothing (review M1)', async () => {
    const dir = crowBuy();
    try {
      const id = await r.offer(dir);
      expect((await r.buy(dir, ['abandon', 'deal-1', id])).code).toBe(0);
      const again = await r.buy(dir, ['approve', 'deal-1', id, BUDGET, '--stop-after-funding']);
      expect(again.code, again.stderr).toBe(1);
      expect(again.stderr).toContain(`"refused":"${id}"`);
      expect(again.stderr).toContain(`you abandoned ${id} with this key, so it is not approved again: nothing is signed or paid`);
      expect(again.stderr).not.toMatch(/\n\s+at /);
      expect(again.log.filter((l) => /^POST /.test(l))).toEqual([]);
      expect((await r.buy(dir, ['resume', 'deal-1'])).stderr).toMatch(/No open deal in deal-1/);
      expect(await r.fundings(id)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 240_000);

  it('abandon during a resume that is finishing the purchase: before the send, the resume stops and nothing is paid; after it, abandon refuses and the resume completes (review M2)', async () => {
    const held = async (dir: string, what: RegExp): Promise<void> => {
      for (const end = Date.now() + 60_000; Date.now() < end; await new Promise((x) => setTimeout(x, 200))) {
        if (readdirSync(dir).filter((f) => f.startsWith('requests-')).some((f) => what.test(readFileSync(join(dir, f), 'utf8')))) return;
      }
      throw new Error(`no run was held at ${what}`);
    };
    for (const at of ['^POST /v1/prepare/agree-and-fund$', AGREE]) {
      const dir = crowBuy();
      try {
        const id = await r.offer(dir);
        await r.buy(dir, ['approve', 'deal-1', id, BUDGET], { at: '^POST /v1/faucet$' });
        const resuming = r.buy(dir, ['resume', 'deal-1'], { at, mode: 'slow', delayMs: 8_000 });
        await held(dir, /^held /m);
        const dropped = await r.buy(dir, ['abandon', 'deal-1', id]);
        const resumed = await resuming;
        if (at === AGREE) {
          expect(dropped.code, 'abandon after the funding is staged').not.toBe(0);
          expect(dropped.stderr).toContain(`an agreement and funding was sent for ${id}`);
          expect(resumed.code, resumed.stderr).toBe(0);
          expect(await r.settled(dir, id)).toBeNull();
        } else {
          expect(dropped.code, dropped.stderr).toBe(0);
          expect(resumed.code).not.toBe(0);
          expect(resumed.stderr).toContain(`${id} was abandoned while this run was finishing it: nothing is sent or paid`);
          expect(resumed.log.filter((l) => /^POST .*\/agree /.test(l))).toEqual([]);
          expect(await r.fundings(id)).toEqual([]);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 240_000);

  it('recovery counts a funding as paid only when every operator serves it: one operator disagreeing leaves it pending, then an honest resume completes (review T1)', async () => {
    const dir = crowBuy();
    try {
      const id = await r.offer(dir);
      await r.buy(dir, ['approve', 'deal-1', id, BUDGET], { at: AGREE });
      const split = await r.buy(dir, ['resume', 'deal-1'], { forge: '^GET /v1/commitments/0x[0-9a-f]{64}/events$', swap: ['"type":"hold.funded"', '"type":"hold.funded.not"'], host: new URL(r.world.urls[1]!).host });
      expect(split.code, split.stderr).toBe(5);
      expect(split.stderr).toContain('every operator must answer and agree on its funding before it counts as paid');
      expect(split.log.filter((l) => /^POST /.test(l))).toEqual([]);
      const honest = await r.buy(dir, ['resume', 'deal-1']);
      expect(honest.code, honest.stderr).toBe(0);
      expect(await r.settled(dir, id)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 240_000);

  it.each([
    ['nothing was sent yet, resumed', '^POST /v1/faucet$', 'kill', 'resume deal-1'],
    ['the agreement and funding was saved and not sent, resumed', AGREE, 'before', 'resume deal-1'],
    ['nothing was sent yet, approved again', '^POST /v1/faucet$', 'kill', 'approve again'],
    ['the offer was approved and not yet checked, resumed by its deal', STATE_READ.source, 'before', 'resume deal-1 <id>'],
    ['the offer was only quoted, approved', null, 'kill', 'approve again'],
  ] as const)('two runs at once, when %s: a run held at any read of the deal while the other funds it finds that funding, and sends nothing', async (_when, at, mode, form) => {
    const args = FORMS.find(([f]) => f === form)![1];
    const start = async (): Promise<{ dir: string; id: string }> => {
      const dir = crowBuy();
      const id = await r.offer(dir);
      if (at) await r.buy(dir, ['approve', 'deal-1', id, BUDGET], { at, mode });
      return { dir, id };
    };
    const probe = await start();
    const dirs = [probe.dir];
    try {
      const alone = await r.buy(probe.dir, args(probe.id), { at: '^POST /v1/prepare/agree-and-fund$', mode: 'before' });
      expect(alone.log.at(-1)).toMatch(/^killed before POST /);
      const reads = alone.log.filter((l) => STATE_READ.test(l)).length, each = r.world.urls.length;
      expect(reads).toBeGreaterThanOrEqual(each);
      expect(reads % each).toBe(0);
      const ends = await Promise.allSettled(Array.from({ length: reads / each }, async (_, k) => {
        const { dir, id } = await start();
        dirs.push(dir);
        const said = `read ${k + 1} of ${reads / each}`, go = join(dir, 'go');
        let ended = false;
        const held = r.buy(dir, args(id), { at: STATE_READ.source, mode: 'slow', nth: k * each + 1, delayMs: 120_000, until: go }).finally(() => (ended = true));
        try {
          const waiting = (): boolean => readdirSync(dir).filter((f) => /^requests-\d+\.log$/.test(f)).some((f) => readFileSync(join(dir, f), 'utf8').includes('held GET '));
          for (let i = 0; !waiting(); i++) {
            if (ended || i > 600) throw new Error(`${said}: the run never reached it`);
            await new Promise((done) => setTimeout(done, 50));
          }
          expect(await r.fundings(id), said).toHaveLength(0);
          const first = await r.buy(dir, args(id));
          expect(first.code, `${said}: ${first.stderr}`).toBe(0);
          expect(await r.fundings(id), said).toHaveLength(1);
        } finally {
          writeFileSync(go, '');
        }
        const second = await held;
        expect(second.code, `${said}: ${second.stderr}`).toBe(0);
        expect(second.log.filter((l) => /^POST /.test(l) && !l.startsWith('POST /v1/faucet ')), said).toEqual([]);
        expect(second.stderr, said).toContain(`"funded":"${id}"`);
        expect(second.stderr, said).not.toContain('"funded":false');
        expect(await r.fundings(id), said).toHaveLength(1);
        expect(await r.settled(dir, id), said).toBeNull();
      }));
      for (const end of ends) if (end.status === 'rejected') throw end.reason;
    } finally {
      await new Promise((done) => setTimeout(done, 200));
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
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
        const old = new Date(Date.now() - 3_600_000);
        utimesSync(`${keyFile}.99999.tmp`, old, old);
      }
      const args = row.form === 'pay fund again' ? ['pay', 'fund', 'deal-1', id, ...sigs] : FORMS.find(([f]) => f === row.form)![1](id);
      if (row.mode === 'slow') {
        expect(first!.code, first!.stderr).toBe(5);
        expect(first!.stderr).toMatch(new RegExp(`The deal record of ${id} is not saved yet\\..*To fetch the record, run: .*buy\\.mjs resume deal-1 ${id}`));
      }
      const runs = await Promise.all((row.twice ? [1, 2] : [1]).map(() => r.buy(dir, args, row.mode === 'slow' ? crash : {}, env)));
      for (const run of runs) expect(run.code, run.stderr).toBe(0);
      if (row.stale) expect(existsSync(`${keyFile}.99999.tmp`), 'a crashed save left a copy of the key file; the next save removes it').toBe(false);
      if (row.noGrant) expect(runs.flatMap((run) => run.log).filter((l) => l.startsWith('POST /v1/faucet '))).toEqual([]);
      if (row.finishing) {
        const approval = JSON.parse(readFileSync(keyFileIn(dir), 'utf8')).approval;
        expect(Date.parse(approval.expiresAt) - Date.parse(approval.at)).toBeLessThanOrEqual(3_600_000);
        expect(runs.map((run) => run.stderr).join('\n')).toContain(`finishing the purchase you approved: ${id}, `);
        expect(runs.map((run) => run.stderr).join('\n')).toContain(`base units of tUSD. Your approval lets resume finish it until ${approval.expiresAt}, the earlier of fundBy and one hour after you approved`);
      }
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

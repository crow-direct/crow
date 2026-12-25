import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { makeKeys, updateKeys } from './buyer-signer.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const SIGNER = fileURLToPath(new URL('./buyer-signer.ts', import.meta.url));
const CHILD = `
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { updateKeys } from ${JSON.stringify(SIGNER)};
const [mode, store, address, tag, count] = process.argv.slice(1);
const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const until = (file) => { while (!existsSync(join(store, file))) nap(1); };
const add = (key, inside = () => {}) => updateKeys(store, address, (s) => { s.scope = { ...s.scope, [key]: 1 }; inside(); });
if (mode === 'hold') add(tag, () => { writeFileSync(join(store, 'in-' + tag), ''); until('go'); });
if (mode === 'once') { writeFileSync(join(store, 'try-' + tag), ''); add(tag); }
if (mode === 'many') for (let i = 0; i < Number(count); i++) add(tag + '-' + i);
if (mode === 'rounds') for (let r = 0; r < Number(count); r++) { until('go-' + r); add(tag + '-' + r); writeFileSync(join(store, 'done-' + tag + '-' + r), ''); }
writeFileSync(join(store, 'done-' + tag), '');
`;

const stores: string[] = [];
afterAll(() => {
  for (const dir of stores) rmSync(dir, { recursive: true, force: true });
});
async function keys(): Promise<{ store: string; address: string; file: string; lock: string; record: () => J }> {
  const store = mkdtempSync(join(tmpdir(), 'buyer-lock-'));
  stores.push(store);
  const { address } = await makeKeys(store, { operators: ['http://127.0.0.1:9', 'http://localhost:9'], log: () => {} });
  const file = join(store, `${address}.json`);
  return { store, address, file, lock: `${file}.lock`, record: () => JSON.parse(readFileSync(file, 'utf8')) };
}
const child = (mode: string, k: { store: string; address: string }, tag: string, count = 0): ChildProcess => spawn(process.execPath, ['--input-type=module', '-e', CHILD, mode, k.store, k.address, tag, String(count)], { stdio: ['ignore', 'ignore', 'pipe'] });
const ended = (c: ChildProcess): Promise<{ code: number | null; err: string }> =>
  new Promise((resolve) => {
    let err = '';
    c.stderr!.on('data', (d: Buffer) => (err += d.toString()));
    c.on('close', (code) => resolve({ code, err }));
  });
const appears = async (file: string): Promise<void> => {
  for (const end = Date.now() + 60_000; !existsSync(file); await new Promise((tick) => setTimeout(tick, 2))) if (Date.now() > end) throw new Error(`${file} never appeared`);
};
const OLD_MS = 31_000;
const left = (store: string): string[] => readdirSync(store).filter((f) => f.includes('.lock') || f.endsWith('.tmp'));
const set = (k: { store: string; address: string }, key: string): void => void updateKeys(k.store, k.address, (s: J) => void (s.scope = { ...s.scope, [key]: 1 }));

describe('buyer-signer.ts, the key file has one writer, and it works under a lock', () => {
  it('a new key never replaces a key file that exists', async () => {
    const k = await keys();
    const before = readFileSync(k.file, 'utf8');
    expect(() => updateKeys(k.store, k.address, () => {}, { ...k.record(), createdAt: 'later' })).toThrow(`${k.file} exists already: a new key never replaces one`);
    expect(readFileSync(k.file, 'utf8')).toBe(before);
    expect(left(k.store)).toEqual([]);
  });

  it('a lock a run killed inside its update left keeps a second run out while it is young, and is taken over once it is 30 s old', async () => {
    const k = await keys();
    const holder = child('hold', k, 'killed');
    const exit = ended(holder);
    await appears(join(k.store, 'in-killed'));
    holder.kill('SIGKILL');
    await exit;
    const lock = JSON.parse(readFileSync(k.lock, 'utf8'));
    expect(lock.pid).toBe(holder.pid);
    const second = ended(child('once', k, 'second'));
    await appears(join(k.store, 'try-second'));
    await new Promise((tick) => setTimeout(tick, 1_000));
    expect(existsSync(join(k.store, 'done-second')), 'the second run has started and waits while the lock is young').toBe(false);
    expect(k.record().scope).toBeUndefined();
    writeFileSync(k.lock, JSON.stringify({ ...lock, at: lock.at - OLD_MS }));
    expect(await second).toEqual({ code: 0, err: '' });
    expect(k.record().scope).toEqual({ second: 1 });
    expect(left(k.store)).toEqual([]);
  }, 60_000);

  it('a lock older than 30 s is taken over, with readable content or none; one a second younger is not', async () => {
    const k = await keys();
    writeFileSync(k.lock, JSON.stringify({ pid: process.pid, at: Date.now() - OLD_MS, token: 'old' }));
    set(k, 'after-old');
    expect(k.record().scope).toEqual({ 'after-old': 1 });
    expect(left(k.store)).toEqual([]);

    writeFileSync(k.lock, '');
    utimesSync(k.lock, new Date(Date.now() - OLD_MS), new Date(Date.now() - OLD_MS));
    set(k, 'after-empty');
    expect(left(k.store)).toEqual([]);

    writeFileSync(k.lock, JSON.stringify({ pid: process.pid, at: Date.now() - 28_500, token: 'nearly' }));
    const started = Date.now();
    set(k, 'after-nearly');
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_000);
    expect(k.record().scope).toEqual({ 'after-old': 1, 'after-empty': 1, 'after-nearly': 1 });
    expect(left(k.store)).toEqual([]);
  }, 60_000);

  it('a live lock makes another process wait, and then both updates land', async () => {
    const k = await keys();
    const holder = child('hold', k, 'holder');
    const held = ended(holder);
    await appears(join(k.store, 'in-holder'));
    const waiter = child('once', k, 'waiter');
    const waited = ended(waiter);
    await appears(join(k.store, 'try-waiter'));
    await new Promise((tick) => setTimeout(tick, 1_000));
    expect(existsSync(join(k.store, 'done-waiter')), 'the second process has started and is still waiting').toBe(false);
    expect(k.record().scope).toBeUndefined();
    writeFileSync(join(k.store, 'go'), '');
    expect(await held).toEqual({ code: 0, err: '' });
    expect(await waited).toEqual({ code: 0, err: '' });
    expect(k.record().scope).toEqual({ holder: 1, waiter: 1 });
    expect(left(k.store)).toEqual([]);
  }, 60_000);

  it.each([[2, 200, 'old'], [4, 300, 'old'], [4, 300, 'old and empty']] as const)('%i processes meet one stale lock, %i times, the lock %s: every time every update lands and no lock is left', async (processes, rounds, kind) => {
    const k = await keys();
    const tags = ['a', 'b', 'c', 'd'].slice(0, processes);
    const runs = tags.map((tag) => ended(child('rounds', k, tag, rounds)));
    for (let r = 0; r < rounds; r++) {
      writeFileSync(k.lock, kind === 'old' ? JSON.stringify({ pid: process.pid, at: Date.now() - OLD_MS, token: `stale-${r}` }) : '');
      if (kind === 'old and empty') utimesSync(k.lock, new Date(Date.now() - OLD_MS), new Date(Date.now() - OLD_MS));
      writeFileSync(join(k.store, `go-${r}`), '');
      await Promise.all(tags.map((tag) => appears(join(k.store, `done-${tag}-${r}`))));
      const scope = k.record().scope;
      expect(tags.map((tag) => scope[`${tag}-${r}`]), `round ${r}`).toEqual(tags.map(() => 1));
      expect(left(k.store), `round ${r}`).toEqual([]);
    }
    expect(await Promise.all(runs)).toEqual(tags.map(() => ({ code: 0, err: '' })));
    expect(Object.keys(k.record().scope)).toHaveLength(processes * rounds);
  }, 180_000);

  it('a break file a killed run left: an old one is cleared and the update lands; one a second younger makes the update wait, then it lands', async () => {
    const k = await keys();
    const aged = (ms: number): void => {
      writeFileSync(`${k.lock}.break`, '99999');
      utimesSync(`${k.lock}.break`, new Date(Date.now() - ms), new Date(Date.now() - ms));
    };
    aged(31_000);
    set(k, 'no-lock');
    expect(left(k.store)).toEqual([]);

    writeFileSync(k.lock, JSON.stringify({ pid: process.pid, at: Date.now() - OLD_MS, token: 'stale' }));
    aged(31_000);
    set(k, 'old-break');
    expect(left(k.store)).toEqual([]);

    writeFileSync(k.lock, JSON.stringify({ pid: process.pid, at: Date.now() - OLD_MS, token: 'stale' }));
    aged(28_500);
    const started = Date.now();
    set(k, 'fresh-break');
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_000);
    expect(k.record().scope).toEqual({ 'no-lock': 1, 'old-break': 1, 'fresh-break': 1 });
    expect(left(k.store)).toEqual([]);
  }, 60_000);

  it('four processes make 100 updates each at once: no field is lost', async () => {
    const k = await keys();
    const tags = ['p', 'q', 'r', 's'];
    expect(await Promise.all(tags.map((tag) => ended(child('many', k, tag, 100))))).toEqual(tags.map(() => ({ code: 0, err: '' })));
    const scope = k.record().scope;
    expect(Object.keys(scope)).toHaveLength(400);
    for (const tag of tags) for (let i = 0; i < 100; i++) expect(scope[`${tag}-${i}`], `${tag}-${i}`).toBe(1);
    expect(left(k.store)).toEqual([]);
  }, 120_000);

  it('an update cannot drop closed, pending or paid, nor replace a signed receipt by none', async () => {
    const k = await keys();
    const pending = { commitmentId: `0x${'11'.repeat(32)}`, nonces: { agreeNonce: '0x01', fundingNonce: '0x02' }, requestKey: 'key-1', bodyHash: `0x${'22'.repeat(32)}` };
    const unsigned = { total: { token: 'tUSD', amount: '2' }, hold: { token: 'tUSD', amount: '2' }, operatorFee: { token: 'tUSD', amount: '0' }, receipt: null };
    const signed = { ...unsigned, receipt: { operator: '0xab', signature: '0xcd' } };
    updateKeys(k.store, k.address, (s: J) => void Object.assign(s, { closed: 'abandoned', pending, paid: unsigned }));
    updateKeys(k.store, k.address, (s: J) => {
      delete s.closed;
      delete s.pending;
      delete s.paid;
    });
    expect(k.record()).toMatchObject({ closed: 'abandoned', pending, paid: unsigned });
    updateKeys(k.store, k.address, (s: J) => void Object.assign(s, { closed: 'reopened', pending: { ...pending, requestKey: 'key-2' }, paid: signed }));
    expect(k.record()).toMatchObject({ closed: 'abandoned', pending, paid: signed });
    updateKeys(k.store, k.address, (s: J) => void (s.paid = unsigned));
    expect(k.record().paid).toEqual(signed);
    expect(left(k.store)).toEqual([]);
  });

  it('an update that throws writes nothing and leaves no lock; a store that cannot be written says so in the tool\'s own words', async () => {
    const k = await keys();
    const before = readFileSync(k.file, 'utf8');
    expect(() => updateKeys(k.store, k.address, (s: J) => {
      s.scope = 'half';
      throw new Error('stop');
    })).toThrow('stop');
    expect(readFileSync(k.file, 'utf8')).toBe(before);
    expect(left(k.store)).toEqual([]);
    chmodSync(k.store, 0o500);
    try {
      expect(() => set(k, 'unwritable')).toThrow(`${k.file} cannot be locked for an update (EACCES): nothing is saved`);
    } finally {
      chmodSync(k.store, 0o700);
    }
    expect(readFileSync(k.file, 'utf8')).toBe(before);
  });
});

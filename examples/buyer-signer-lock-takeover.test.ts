import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { makeKeys, updateKeys } from './buyer-signer.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const WAITS = 20;

const other = vi.hoisted(() => ({ lock: '', arrives: false, lockStands: false, inside: false, waited: 0, youngLocksRemoved: 0 }));
vi.mock('node:fs', async (orig) => {
  const fs = (await orig()) as typeof import('node:fs');
  const writeFileSync = ((p: J, data: J, options: J) => {
    const creates = options?.flag === 'wx';
    if (creates && p === other.lock && other.lockStands && ++other.waited >= WAITS) {
      fs.rmSync(other.lock);
      other.lockStands = other.inside = false;
    }
    fs.writeFileSync(p, data, options);
    if (creates && p === `${other.lock}.break` && other.arrives) {
      other.arrives = false;
      fs.rmSync(other.lock);
      fs.writeFileSync(other.lock, '', { flag: 'wx', mode: 0o600 });
      other.lockStands = other.inside = true;
    }
  }) as typeof fs.writeFileSync;
  const rmSync = ((p: J, options: J) => {
    if (p === other.lock && other.lockStands) {
      other.youngLocksRemoved++;
      other.lockStands = false;
    }
    fs.rmSync(p, options);
  }) as typeof fs.rmSync;
  return { ...fs, default: { ...fs, writeFileSync, rmSync }, writeFileSync, rmSync };
});

const stores: string[] = [];
afterAll(() => {
  for (const dir of stores) rmSync(dir, { recursive: true, force: true });
});

describe('buyer-signer.ts, taking over a stale lock that has no content', () => {
  it('a run that judged an old empty lock stale does not remove the empty lock another run has just created in its place, and waits for that run', async () => {
    const store = mkdtempSync(join(tmpdir(), 'buyer-lock-takeover-'));
    stores.push(store);
    const { address } = await makeKeys(store, { operators: ['http://127.0.0.1:9', 'http://localhost:9'], log: () => {} });
    const file = join(store, `${address}.json`);
    other.lock = `${file}.lock`;
    writeFileSync(other.lock, '');
    utimesSync(other.lock, new Date(Date.now() - 31_000), new Date(Date.now() - 31_000));
    other.arrives = true;

    let besideTheOther: boolean | null = null;
    updateKeys(store, address, (s: J) => {
      besideTheOther = other.inside;
      s.scope = 'landed';
    });

    expect(other.arrives, 'the other run took over the stale lock first').toBe(false);
    expect(other.youngLocksRemoved, 'locks younger than 30 s that this run removed').toBe(0);
    expect(besideTheOther, 'this run entered its update while the other run was inside its own').toBe(false);
    expect(other.waited).toBe(WAITS);
    expect(JSON.parse(readFileSync(file, 'utf8')).scope).toBe('landed');
    expect(readdirSync(store).filter((f) => f.includes('.lock'))).toEqual([]);
  });
});

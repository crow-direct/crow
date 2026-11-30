import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error -- a plain .mjs script with no types
import { changes, datedName, keep, literal, recordCopies, regenerateDeployments, substitute, sweep, sweepSummary, trackedFiles } from '../scripts/record-copies.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const OLD_NAME = 'contracts/deployments/sepolia-2000-01-01T0000Z-domain-0.0.json';
type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const readJson = (path: string): J => JSON.parse(readFileSync(join(root, path), 'utf8'));
const LIVE = 'contracts/deployments/sepolia.json';
function recordWithCutContracts(): J {
  const dir = join(root, 'contracts/deployments');
  const found = readdirSync(dir)
    .filter((f) => /^sepolia-\d{4}-\d{2}-\d{2}(T\d{4}Z)?-domain-[\d.]+\.json$/.test(f))
    .sort()
    .reverse()
    .map((f) => readJson(`contracts/deployments/${f}`))
    .find((r) => r.bonds && r.permit2Collector && r.contracts?.HoldbackBonds && r.contracts?.Permit2PaymentCollector); // not in phase one
  if (!found) throw new Error('no kept record holds the contracts phase one cut; the dated records are kept for good');
  return found;
}

let n = 0;
const fresh = (old: string) => `0x${(++n).toString(16).padStart(old.length - 2, 'e')}`;

function madeUp(old: J): J {
  const map = new Map<string, string>();
  const swap = (v: string) => {
    const k = v.toLowerCase();
    if (k === old.multicall.toLowerCase()) return v;
    if (!map.has(k)) map.set(k, fresh(v));
    return map.get(k)!;
  };
  const r: J = structuredClone(old);
  for (const k of ['escrow', 'erc3009Collector', 'rules', 'beacon']) r[k] = swap(r[k]);
  r.token.address = swap(r.token.address);
  r.token.tx = swap(r.token.tx);
  r.token.domainSeparator = swap(r.token.domainSeparator);
  r.commit = 'f'.repeat(40);
  r.beaconMarginSec = 29;
  delete r.bonds;
  delete r.permit2Collector; // not in phase one
  delete r.permit2; // not in phase one
  delete r.checks.permit2CodeHash; // not in phase one
  delete r.contracts.Permit2PaymentCollector; // not in phase one
  delete r.contracts.HoldbackBonds; // not in phase one
  for (const c of Object.values(r.contracts) as J[]) {
    c.address = swap(c.address);
    c.tx = swap(c.tx);
    if (c.tokenStoreImplementation) c.tokenStoreImplementation = swap(c.tokenStoreImplementation);
    c.args = c.args.map((a: string) => (/^0x/.test(a) ? swap(a) : a));
  }
  r.contracts.HoldbackRules.args = [r.escrow, r.erc3009Collector, '86400', r.beacon, r.token.address, '29'];
  return r;
}

describe('the pieces', () => {
  const old = recordWithCutContracts();

  it('pairs values by field name, never by position, and retires the cut contracts only', () => {
    const neu = madeUp(old);
    const { pairs, retired } = changes(old, neu);
    expect(pairs.get(old.rules.toLowerCase())).toBe(neu.rules);
    expect(pairs.get(old.token.address.toLowerCase())).toBe(neu.token.address);
    expect(pairs.has(old.multicall.toLowerCase())).toBe(false);
    expect(retired.has(old.bonds.toLowerCase())).toBe(true);
    expect(retired.has(old.permit2Collector.toLowerCase())).toBe(true); // not in phase one
    expect(retired.has(old.permit2.toLowerCase())).toBe(false); // not in phase one
  });

  it('pairs every value of a phase-one record by name and retires nothing, since it holds no cut contract', () => {
    const live = readJson(LIVE);
    const neu = madeUp(live);
    const { pairs, retired } = changes(live, neu);
    for (const k of ['escrow', 'erc3009Collector', 'rules', 'beacon']) expect(pairs.get(live[k].toLowerCase()), k).toBe(neu[k]);
    expect(pairs.get(live.token.address.toLowerCase())).toBe(neu.token.address);
    expect(pairs.get(live.contracts.HoldbackRules.tx.toLowerCase())).toBe(neu.contracts.HoldbackRules.tx);
    expect([live.bonds, live.permit2Collector, live.contracts.HoldbackBonds, live.contracts.Permit2PaymentCollector]).toEqual([undefined, undefined, undefined, undefined]); // not in phase one
    expect([...retired]).toEqual([]);
  });

  it('writes each replacement in the letter case it found', () => {
    const neu = madeUp(old);
    const { pairs } = changes(old, neu);
    const text = `${old.rules} ${old.rules.toLowerCase()} ${old.rules.toUpperCase().replace('0X', '0x')} ${old.rules}ff`;
    const { text: out, count } = substitute(text, pairs, old);
    expect(count).toBe(3);
    expect(out).toBe(`${neu.rules} ${neu.rules.toLowerCase()} 0x${neu.rules.slice(2).toUpperCase()} ${old.rules}ff`);
  });

  it('refuses a record that maps one old value to two new ones', () => {
    const neu = madeUp(old);
    neu.contracts.HoldbackRules.address = fresh(old.rules);
    expect(() => changes(old, neu)).toThrow(/becomes both/);
  });

  it('regenerates the SEPOLIA constant whole, in the repository style', () => {
    const neu = madeUp(old);
    const ts = regenerateDeployments(readFileSync(join(root, 'examples/deployments.ts'), 'utf8'), neu);
    expect(ts).toContain(`export const SEPOLIA: DeploymentFile | null = ${literal(neu)};`);
    expect(ts).not.toContain(old.rules);
    expect(ts).toContain('the contracts at\n * fffffff.');
  });
});

describe('keep: the live record copied to its dated name', () => {
  const reads = (o: { chain?: number; at?: string; version?: string } = {}) => ({
    chainId: () => o.chain ?? 11155111,
    blockTime: () => o.at ?? '2026-11-04T09:41:12.000Z',
    domainVersion: () => o.version ?? '0.7',
  });
  const setUp = (record: J) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 't383-keep-')));
    mkdirSync(join(dir, 'contracts/deployments'), { recursive: true });
    writeFileSync(join(dir, 'contracts/deployments/sepolia.json'), `${JSON.stringify(record, null, 2)}\n`);
    return dir;
  };
  const live = JSON.parse(readFileSync(join(root, 'contracts/deployments/sepolia.json'), 'utf8'));

  it("names a record without deployedAt by its first block's time, and the domain its contract signs under", () => {
    const dir = setUp({ ...live, deployedAt: undefined });
    const lines: string[] = [];
    expect(keep({ root: dir, rpc: 'http://127.0.0.1:1', reads: reads(), log: (l: string) => lines.push(l) })).toBe('contracts/deployments/sepolia-2026-11-04T0941Z-domain-0.7.json');
    expect(readFileSync(join(dir, 'contracts/deployments/sepolia-2026-11-04T0941Z-domain-0.7.json'), 'utf8')).toBe(readFileSync(join(dir, 'contracts/deployments/sepolia.json'), 'utf8'));
    expect(lines.at(-1)).toBe(`record-copies: after the deploy, run: node ${join(root, 'scripts/record-copies.mjs')} --root ${dir} --old contracts/deployments/sepolia-2026-11-04T0941Z-domain-0.7.json --new contracts/deployments/sepolia.json`);
  });

  it('gives two deployments on the same day two names, from their own deployedAt', () => {
    const names = ['2026-11-20T09:03:59Z', '2026-11-20T16:47:00Z'].map((at) => keep({ root: setUp({ ...live, deployedAt: at }), rpc: 'x', reads: reads({ at: 'never read' }), log: () => {} }));
    expect(names).toEqual(['contracts/deployments/sepolia-2026-11-20T0903Z-domain-0.7.json', 'contracts/deployments/sepolia-2026-11-20T1647Z-domain-0.7.json']);
  });

  it('refuses another chain, and a dated file of the same name with other content; the same content is a no-op', () => {
    const dir = setUp({ ...live, deployedAt: '2026-11-20T09:03:59Z' });
    expect(() => keep({ root: dir, rpc: 'x', reads: reads({ chain: 31337 }), log: () => {} })).toThrow('the RPC serves chain 31337, the live record chain 11155111');
    const name = keep({ root: dir, rpc: 'x', reads: reads(), log: () => {} });
    const lines: string[] = [];
    expect(keep({ root: dir, rpc: 'x', reads: reads(), log: (l: string) => lines.push(l) })).toBe(name);
    expect(lines[0]).toContain('already holds the live record');
    writeFileSync(join(dir, name), '{}\n');
    expect(() => keep({ root: dir, rpc: 'x', reads: reads(), log: () => {} })).toThrow(/exists with other content: .*nothing was written/);
  });

  it('refuses a time or a version it cannot name a file by', () => {
    expect(() => datedName('yesterday', '0.8')).toThrow(/not an ISO time/);
    expect(() => datedName('2026-11-20T09:03:59Z', '0.8/../x')).toThrow(/not a version number/);
  });
});

describe('the sweep over tracked paths that are not regular files', () => {
  it('skips a gitlink that is an empty folder or absent, follows a link to a file, names each skipped path, and still finds every pin', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 't383-gitlink-')));
    try {
      const git = (...args: string[]) => {
        const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
        if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
      };
      git('init', '-q');
      const pin = `0x${'ab'.repeat(20)}`;
      mkdirSync(join(dir, 'apps'), { recursive: true });
      writeFileSync(join(dir, 'apps/pin.ts'), `export const RULES = '${pin}';\n`);
      writeFileSync(join(dir, 'outside.txt'), `rules ${pin}\n`);
      symlinkSync(join(dir, 'outside.txt'), join(dir, 'apps/linked.txt'));
      symlinkSync(join(dir, 'gone.txt'), join(dir, 'apps/dangling.txt'));
      git('add', 'apps/pin.ts', 'apps/linked.txt', 'apps/dangling.txt');
      for (const sub of ['lib/checked-out-empty', 'lib/absent']) git('update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},${sub}`);
      mkdirSync(join(dir, 'lib/checked-out-empty'), { recursive: true });
      const s = sweep(dir, new Set([pin.toLowerCase()]));
      expect(s.found.sort()).toEqual([`apps/linked.txt:1: ${pin}`, `apps/pin.ts:1: ${pin}`]);
      expect(s.read).toBe(2);
      expect(s.paths['a submodule'].sort()).toEqual(['lib/absent', 'lib/checked-out-empty']);
      expect(s.paths['a link to nothing']).toEqual(['apps/dangling.txt']);
      expect(sweepSummary(s)).toBe(`the sweep read 2 tracked file(s); skipped ${s.paths['a link to nothing'].length} a link to nothing (apps/dangling.txt); 2 a submodule (${s.paths['a submodule'].join(', ')})`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the command on a copy of the repository', () => {
  let copy: string;
  let neu: J;
  let old: J;
  let lines: string[];
  let code: number;

  beforeAll(() => {
    copy = realpathSync(mkdtempSync(join(tmpdir(), 't383-copies-')));
    for (const file of trackedFiles(root)) {
      const from = join(root, file);
      if (!existsSync(from) || statSync(from).isDirectory()) continue;
      mkdirSync(dirname(join(copy, file)), { recursive: true });
      cpSync(from, join(copy, file));
    }
    for (const dir of ['', 'examples', 'site']) {
      const nm = join(root, dir, 'node_modules');
      if (existsSync(nm)) symlinkSync(nm, join(copy, dir, 'node_modules'));
    }
    old = JSON.parse(readFileSync(join(copy, 'contracts/deployments/sepolia.json'), 'utf8'));
    writeFileSync(join(copy, OLD_NAME), readFileSync(join(copy, 'contracts/deployments/sepolia.json')));
    neu = madeUp(old);
    writeFileSync(join(copy, 'contracts/deployments/sepolia.json'), `${JSON.stringify(neu, null, 2)}\n`);
    lines = [];
    code = recordCopies({ root: copy, oldPath: OLD_NAME, newPath: 'contracts/deployments/sepolia.json', log: (l: string) => lines.push(l) });
  }, 300_000);

  afterAll(() => rmSync(copy, { recursive: true, force: true }));

  it('passes, and names what it replaced; or fails only on the lines the words package still owes', () => {
    const out = lines.join('\n');
    const cutShape = Boolean(old.contracts.HoldbackBonds || old.contracts.Permit2PaymentCollector); // not in phase one
    const retired = cutShape ? 3 : 0;
    const vault = old.bonds ? String(old.bonds).toLowerCase() : null;
    const owed = vault === null ? [] : readFileSync(join(root, 'site/llms.txt'), 'utf8').split('\n').flatMap((l, i) => (l.toLowerCase().includes(vault) ? [`site/llms.txt:${i + 1}: ${vault}`] : []));
    if (owed.length === 0) {
      expect(out, out).toMatch(new RegExp(`record-copies: pass: \\d+ value\\(s\\) replaced, ${retired} retired`));
      expect(code).toBe(0);
    } else {
      expect(code).toBe(1);
      const left = lines.filter((l) => l.startsWith('  ')).map((l) => l.trim());
      expect(left, out).toEqual(owed);
    }
  });

  it('leaves every pin naming the new record', () => {
    const llms = readFileSync(join(copy, 'site/llms.txt'), 'utf8');
    expect(llms).toContain(neu.rules.toLowerCase());
    expect(llms).not.toContain(old.rules.toLowerCase());
    expect(JSON.parse(readFileSync(join(copy, 'packages/settlement/evm/accepted-tokens.json'), 'utf8'))['11155111'].address).toBe(neu.token.address);
    expect(readFileSync(join(copy, 'site/try.mjs'), 'utf8')).toContain(neu.rules);
  });

  it("leaves the site's own check passing on the new pins", () => {
    const r = spawnSync(process.execPath, [join(copy, 'site/check.mjs')], { cwd: copy, encoding: 'utf8' });
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
  });

  it('fails when a file outside its list still pins an old value, and names the line', () => {
    writeFileSync(join(copy, 'apps/operator/src/stray-pin.ts'), `export const RULES = '${old.rules}';\n`);
    const again: string[] = [];
    const c = recordCopies({ root: copy, oldPath: OLD_NAME, newPath: 'contracts/deployments/sepolia.json', build: false, log: (l: string) => again.push(l) });
    expect(c).toBe(1);
    expect(again.join('\n')).toContain(`apps/operator/src/stray-pin.ts:1: ${old.rules.toLowerCase()}`);
  });

  it('finds a pin with no 0x, padded to 32 bytes, or inside a longer hex string (review of PR 425)', () => {
    const body = old.rules.slice(2).toLowerCase();
    writeFileSync(join(copy, 'apps/operator/src/stray-pin.ts'), '');
    const forms = { 'no-prefix.json': `{"rules": "${body}"}`, 'padded.txt': `0x${'0'.repeat(24)}${body}`, 'embedded.txt': `0xdeadbeef${body.toUpperCase()}` };
    for (const [name, text] of Object.entries(forms)) writeFileSync(join(copy, 'apps/operator/src', name), `${text}\n`);
    const again: string[] = [];
    expect(recordCopies({ root: copy, oldPath: OLD_NAME, newPath: 'contracts/deployments/sepolia.json', build: false, log: (l: string) => again.push(l) })).toBe(1);
    for (const name of Object.keys(forms)) expect(again.join('\n')).toContain(`apps/operator/src/${name}:1: 0x${body}`);
  });

  it('sweeps the current docs: only dated history and the pages a later step rewrites are left out', () => {
    writeFileSync(join(copy, 'docs/quickstart.md'), `${readFileSync(join(copy, 'docs/quickstart.md'), 'utf8')}\nrules: ${old.rules}\n`);
    const again: string[] = [];
    expect(recordCopies({ root: copy, oldPath: OLD_NAME, newPath: 'contracts/deployments/sepolia.json', build: false, log: (l: string) => again.push(l) })).toBe(1);
    expect(again.join('\n')).toMatch(/docs\/quickstart\.md:\d+: 0x/);
  });
});

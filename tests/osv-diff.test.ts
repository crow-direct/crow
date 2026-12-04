import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { added, findings, parse, report } from '../scripts/osv-diff.mjs';

const script = new URL('../scripts/osv-diff.mjs', import.meta.url).pathname;

type Pkg = { name: string; version: string; ecosystem?: string; groups?: { ids: string[]; aliases?: string[] }[]; vulns?: { id: string; aliases?: string[] }[] };
const scan = (path: string, pkgs: Pkg[]) => ({
  results: [{
    source: { path, type: 'lockfile' },
    packages: pkgs.map((p) => ({
      package: { name: p.name, version: p.version, ecosystem: p.ecosystem ?? 'npm' },
      vulnerabilities: p.vulns ?? [],
      groups: p.groups ?? [],
    })),
  }],
});

const crossSpawn = { name: 'cross-spawn', version: '7.0.6', groups: [{ ids: ['GHSA-m6qr-m48x-3xhh'], aliases: ['CVE-2026-0001'] }] };
const lodash = { name: 'lodash', version: '4.17.20', groups: [{ ids: ['GHSA-35jh-r3h4-6jhm'], aliases: ['CVE-2021-23337'] }] };

describe('the dependency scan fails a pull request only on advisories it adds (T-683)', () => {
  it('passes when the head has only the advisories the base already has', () => {
    const base = findings(scan('/w/base/pnpm-lock.yaml', [crossSpawn]), '/w/base');
    const head = findings(scan('/w/head/pnpm-lock.yaml', [crossSpawn]), '/w/head');
    expect(added(base, head)).toEqual([]);
    expect(report(base, head).ok).toBe(true);
  });

  it('fails on a package version the head adds with a known advisory, and names it', () => {
    const base = findings(scan('/w/base/pnpm-lock.yaml', [crossSpawn]), '/w/base');
    const head = findings(scan('/w/head/pnpm-lock.yaml', [crossSpawn, lodash]), '/w/head');
    const r = report(base, head);
    expect(r.ok).toBe(false);
    expect(r.text).toContain('Advisories this pull request adds: 1\n  CVE-2021-23337, GHSA-35jh-r3h4-6jhm: npm lodash 4.17.20 in pnpm-lock.yaml');
    expect(r.text).toContain('Advisories on the base commit: 1');
    expect(r.text).toContain('Advisories on the head commit: 2');
  });

  it('fails on a new advisory for a package the base already has', () => {
    const base = findings(scan('pnpm-lock.yaml', [crossSpawn]));
    const head = findings(scan('pnpm-lock.yaml', [{ ...crossSpawn, groups: [...crossSpawn.groups, { ids: ['GHSA-ghv9-86vm-4v8m'] }] }]));
    expect(added(base, head).map((f) => f.ids)).toEqual([['GHSA-ghv9-86vm-4v8m']]);
  });

  it('passes a version bump that keeps the same advisory, and a match on an alias', () => {
    const base = findings(scan('pnpm-lock.yaml', [crossSpawn]));
    const head = findings(scan('pnpm-lock.yaml', [{ name: 'cross-spawn', version: '7.0.7', groups: [{ ids: ['CVE-2026-0001'] }] }]));
    expect(added(base, head)).toEqual([]);
  });

  it('fails when the same advisory reaches a different package', () => {
    const base = findings(scan('pnpm-lock.yaml', [crossSpawn]));
    const head = findings(scan('pnpm-lock.yaml', [crossSpawn, { ...crossSpawn, name: 'cross-spawn-fork' }]));
    expect(added(base, head).map((f) => f.name)).toEqual(['cross-spawn-fork']);
  });

  it('reads vulnerabilities when a package has no groups, and an empty file as no results', () => {
    const head = findings(scan('Cargo.lock', [{ name: 'url', version: '2.5.8', ecosystem: 'crates.io', vulns: [{ id: 'RUSTSEC-2026-0592', aliases: ['GHSA-aaaa-bbbb-cccc'] }] }]));
    expect(head).toEqual([{ ecosystem: 'crates.io', name: 'url', version: '2.5.8', source: 'Cargo.lock', ids: ['GHSA-aaaa-bbbb-cccc', 'RUSTSEC-2026-0592'] }]);
    expect(findings(parse(''))).toEqual([]);
    expect(findings(parse('{}'))).toEqual([]);
  });

  it('exits 1 from the command line when the head adds an advisory, 0 when it does not, 2 without both files', () => {
    const d = mkdtempSync(join(tmpdir(), 'osv-diff-'));
    writeFileSync(join(d, 'base.json'), JSON.stringify(scan('pnpm-lock.yaml', [crossSpawn])));
    writeFileSync(join(d, 'same.json'), JSON.stringify(scan('pnpm-lock.yaml', [crossSpawn])));
    writeFileSync(join(d, 'more.json'), JSON.stringify(scan('pnpm-lock.yaml', [crossSpawn, lodash])));
    const run = (...args: string[]) => {
      try {
        return { code: 0, out: execFileSync(process.execPath, [script, ...args], { encoding: 'utf8', stdio: 'pipe' }) };
      } catch (e) {
        const err = e as { status: number; stdout: string };
        return { code: err.status, out: err.stdout };
      }
    };
    expect(run(join(d, 'base.json'), join(d, 'same.json'))).toMatchObject({ code: 0 });
    const fail = run(join(d, 'base.json'), join(d, 'more.json'));
    expect(fail.code).toBe(1);
    expect(fail.out).toContain('lodash 4.17.20');
    expect(run(join(d, 'base.json')).code).toBe(2);
  });

  it('fails closed on a file that is not JSON', () => {
    expect(() => parse('Scanning dir ./')).toThrow();
  });
});

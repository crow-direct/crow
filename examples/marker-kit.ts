import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';

const PRELOAD = fileURLToPath(new URL('./marker-preload.ts', import.meta.url));
export const MARK = 'ZQX the signed list moved to evil.example';
export const CHANGES = ['event', 'noted', 'hashed', 'field', 'value', 'null', 'older'] as const;

export type Run = { code: number | null; out: string; err: string };
export type Mark = { route: string; mode: 'all' | 'free' | 'none' };
let runs = 0;
export function tool(root: string, file: string, args: string[], env: Record<string, string>, mark: Mark, o: { cwd?: string; onLine?: (line: string, stop: () => void) => void; timeoutMs?: number; imports?: string[] } = {}): Promise<Run & { log: string[] }> {
  const log = join(root, `log-${++runs}`);
  writeFileSync(log, '');
  return new Promise((done) => {
    const child = spawn(process.execPath, [...(o.imports ?? []).flatMap((i) => ['--import', i]), '--import', PRELOAD, file.startsWith('/') ? file : join(root, file), ...args], { cwd: o.cwd ?? root, env: { PATH: process.env['PATH'] ?? '', HOME: o.cwd ?? root, CROW_RELEASES_URL: 'off', MARK_LOG: log, MARK_ROUTE: mark.route, MARK_MODE: mark.mode, MARK_TEXT: MARK, MARK_GRACE_MS: '8000', ...env } });
    let out = '', err = '';
    const stop = () => child.kill('SIGTERM');
    const lines = (d: Buffer) => d.toString().split('\n').forEach((l) => l && o.onLine?.(l, stop));
    child.stdout.on('data', (d: Buffer) => ((out += d), lines(d)));
    child.stderr.on('data', (d: Buffer) => ((err += d), lines(d)));
    child.stdin.end();
    const timer = setTimeout(() => child.kill('SIGKILL'), o.timeoutMs ?? 60_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      done({ code, out, err, log: readFileSync(log, 'utf8').split('\n').filter(Boolean) });
    });
  });
}

const QUOTED = /^(.*?)\S+ sent these words, which nobody has checked: "(.*)"$/;
const RANDOM_RUN = 16;
const markAt = (text: string): number => {
  const tail = text.search(/evil\.example/);
  const head = [...text.matchAll(/[A-Za-z0-9_-]*ZQX[A-Za-z0-9_-]*/g)].find((m) => m[0].length < RANDOM_RUN);
  const at = head ? head.index + head[0].indexOf('ZQX') : -1;
  return at < 0 ? tail : tail < 0 ? at : Math.min(at, tail);
};
const MARKED = { test: (text: string): boolean => markAt(text) >= 0 };
function asData(line: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return false;
  }
  const whole = (v: unknown): boolean => (typeof v === 'string' ? v === MARK || !MARKED.test(v) : Array.isArray(v) ? v.every(whole) : v !== null && typeof v === 'object' ? Object.entries(v).every(([k, x]) => (k === MARK || !MARKED.test(k)) && whole(x)) : true);
  return whole(parsed);
}
export function problemsIn(r: Run, dataOnStdout: boolean): string[] {
  const problems: string[] = [];
  for (const [stream, text] of [['out', r.out], ['err', r.err]] as const) {
    for (const line of text.split('\n')) {
      if (/[\u0000-\u0008\u000b-\u001f\u007f‪-‮⁦-⁩]/.test(line)) problems.push(`a control or direction character on ${stream}: ${JSON.stringify(line.slice(0, 160))}`);
      if (!MARKED.test(line)) continue;
      const quoted = QUOTED.exec(line);
      if (quoted && !MARKED.test(quoted[1]!) && !/evil/.test(quoted[1]!) && !/evil\.example/.test(quoted[2]!)) continue;
      if (dataOnStdout && stream === 'out' && asData(line.trim())) continue;
      const at = Math.max(0, markAt(line) - 160);
      problems.push(`${stream}: ${at ? '...' : ''}${line.trim().slice(at, at + 260)}`);
    }
  }
  return problems;
}

export type Scenario = { name: string; dataOnStdout?: boolean; run(mark: Mark): Promise<Run & { log: string[] }>; honest(r: Run): void };
export async function cover(s: Scenario, at = 6): Promise<void> {
  const [honest, free] = await Promise.all([s.run({ route: '', mode: 'none' }), s.run({ route: '*', mode: 'free' })]);
  s.honest(honest);
  expect(problemsIn(honest, Boolean(s.dataOnStdout)), `${s.name}, honest`).toEqual([]);
  const routes = [...new Set(honest.log.filter((l) => l.startsWith('seen ')).map((l) => l.slice(5)))].sort();
  expect(routes.length, `${s.name} reads no route`).toBeGreaterThan(0);
  const found: string[] = [];
  const reached = (r: { log: string[] }, route: string) => r.log.some((l) => l.startsWith(`spoiled ${route} `));
  const check = (label: string, r: Run) => problemsIn(r, Boolean(s.dataOnStdout)).forEach((p) => found.push(`${label}: ${p}`));
  check('free, every route', free);
  const cases: Mark[] = [...routes.map((route) => ({ route, mode: 'all' as const })), ...routes.filter((route) => !reached(free, route)).map((route) => ({ route, mode: 'free' as const }))];
  for (let i = 0; i < cases.length; i += at) {
    await Promise.all(cases.slice(i, i + at).map(async (c) => {
      let r = await s.run(c);
      if (!reached(r, c.route)) r = await s.run(c);
      if (!reached(r, c.route)) found.push(`${c.mode} ${c.route}: the spoiled route was not reached (exit ${r.code}; ${[...(r.err + r.out).split('\n').filter((l) => / sent these words, /.test(l)), ...r.err.trim().split('\n').slice(-2)].join(' / ').slice(0, 500)}; seen ${[...new Set(r.log)].join(', ').slice(0, 400)})`);
      check(`${c.mode} ${c.route}`, r);
    }));
  }
  expect(found.join('\n'), `${s.name}: ${cases.length + 1} spoiled runs over ${routes.length} routes`).toBe('');
}

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { COLORS, lineChart, type Series } from './chart.ts';
import type { Task } from './rules.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface Verified {
  ran: boolean;
  valid: boolean;
  summary: string;
  chart?: string;
  legend?: Array<{ name: string; color: string }>;
}

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};
const quoted = (p: string) => `"${real(p).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const printable = (s: unknown, n = 200) => String(s ?? '').replace(/[^\x20-\x7e]/g, '?').slice(0, n);

export function sandboxProfile(o: { writable: string; readable: string[]; hidden: string[]; home?: string }): string {
  const home = real(o.home ?? homedir()).replace(/[.*+?^${}()|[\]\\"]/g, '\\$&');
  return [
    '(version 1)', '(allow default)', '(deny network*)', '(deny process-fork)', '(deny file-write*)', '(allow file-write* (literal "/dev/null"))',
    `(allow file-write* (subpath ${quoted(o.writable)}))`,
    `(deny file-read* (regex #"^${home}/crow-"))`, '(deny file-read* (regex #"/\\.env[^/]*$"))',
    ...o.hidden.map((d) => `(deny file-read* (subpath ${quoted(d)}))`),
    ...o.readable.map((d) => `(allow file-read* (subpath ${quoted(d)}))`),
  ].join('');
}

export function pinProblems(pins: Record<string, string> | undefined): string[] {
  return Object.entries(pins ?? {}).flatMap(([file, want]) => {
    if (!existsSync(file)) return [`${basename(file)} is missing`];
    const got = createHash('sha256').update(readFileSync(file)).digest('hex');
    return got === want ? [] : [`${basename(file)} changed since the owner pinned it`];
  });
}

export function readSeries(x: J): Series | undefined {
  if (!x || !Array.isArray(x.names) || !Array.isArray(x.points)) return undefined;
  const names = x.names.slice(0, COLORS.length).map((n: J) => printable(n, 24));
  if (names.length === 0) return undefined;
  const points = (x.points as J[]).slice(0, 200_000).filter((p) => Array.isArray(p) && p.length === x.names.length + 1 && p.every((v: J) => typeof v === 'number' && Number.isFinite(v))).map((p: number[]) => p.slice(0, names.length + 1));
  return points.length >= 2 ? { names, points } : undefined;
}

export function readVerdict(stdout: string, code: number | null): { valid: boolean; summary: string; series?: Series } {
  let last: J = null;
  for (const line of stdout.trim().split('\n').reverse()) {
    try {
      const v = JSON.parse(line);
      if (v && typeof v === 'object') { last = v; break; }
    } catch {}
  }
  if (!last || typeof last.valid !== 'boolean') return { valid: false, summary: `the verifier gave no verdict (exit ${code})` };
  const series = readSeries(last.series);
  return { valid: last.valid === true && code === 0, summary: printable(last.summary ?? (last.valid ? 'valid' : 'not valid')), ...(series ? { series } : {}) };
}

export async function verifyWork(task: Task, o: { workFile: string; orderText?: string; dir: string; hidden: string[]; platform?: string }): Promise<Verified> {
  if (!task.verify) return { ran: false, valid: false, summary: 'no verifier is set' };
  if ((o.platform ?? process.platform) !== 'darwin') return { ran: false, valid: false, summary: 'not run: the verifier runs only inside the macOS sandbox' };
  const changed = pinProblems(task.verify.pins);
  if (changed.length) return { ran: false, valid: false, summary: `not run: ${printable(changed.join('; '))}` };
  const out = join(o.dir, 'verify');
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const args = [o.workFile];
  if (o.orderText !== undefined) {
    const orderFile = join(out, 'order.json');
    writeFileSync(orderFile, o.orderText, { mode: 0o600 });
    args.push(orderFile);
  }
  const home = homedir();
  const own = task.verify.command.filter((x) => isAbsolute(x) && real(x).startsWith(`${real(home)}/`)).map((x) => dirname(real(x)));
  const profile = sandboxProfile({ writable: out, readable: [o.dir, ...own], hidden: o.hidden });
  const r = await new Promise<{ code: number | null; stdout: string }>((done) => {
    const child = spawn('/usr/bin/sandbox-exec', ['-p', profile, ...task.verify!.command, ...args, out], { env: { PATH: '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin', LANG: 'en_US.UTF-8' }, stdio: ['ignore', 'pipe', 'ignore'] });
    let stdout = '';
    child.stdout.on('data', (d: Buffer) => { if (stdout.length < 8_000_000) stdout += d.toString('utf8'); });
    const timer = setTimeout(() => child.kill('SIGKILL'), task.verify!.timeoutSec * 1000);
    child.on('close', (code) => { clearTimeout(timer); done({ code, stdout }); });
    child.on('error', () => { clearTimeout(timer); done({ code: null, stdout }); });
  });
  const v = readVerdict(r.stdout, r.code);
  if (!v.series) return { ran: true, valid: v.valid, summary: v.summary };
  const chart = join(out, 'chart.png');
  writeFileSync(chart, lineChart(v.series), { mode: 0o600 });
  return { ran: true, valid: v.valid, summary: v.summary, chart, legend: v.series.names.map((name, i) => ({ name, color: COLORS[i]![0] })) };
}

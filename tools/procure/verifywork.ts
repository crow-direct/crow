import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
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
const SYSTEM = ['/System/Library', '/System/Cryptexes', '/System/Volumes/Preboot', '/System/iOSSupport', '/usr', '/bin', '/sbin', '/Library', '/opt/homebrew', '/private/etc', '/private/var/db', '/dev', '/Applications/Xcode.app'];
const NO_EXEC = ['/usr/bin/open', '/usr/bin/osascript', '/usr/bin/curl', '/usr/bin/nc', '/usr/bin/ssh', '/usr/bin/scp', '/usr/bin/sftp'];
const SCRIPT = /\.(py|pyc|js|mjs|cjs|ts|mts|sh|bash|zsh|rb|pl|lua|php)$/i;

const within = (child: string, parent: string) => child === parent || child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);

export function safeReadable(dir: string, o: { home?: string; hidden: string[] }): boolean {
  const d = real(dir);
  const home = real(o.home ?? homedir());
  if (d === '/' || d === home || within(home, d)) return false;
  if (o.hidden.some((h) => within(real(h), d) || within(d, real(h)))) return false;
  if (within(d, home) && /^crow-/.test(d.slice(home.length + 1).split(sep)[0] ?? '')) return false;
  return true;
}

const anyCase = (p: string) => p.replace(/[.*+?^${}()|[\]\\"]/g, '\\$&').replace(/[a-zA-Z]/g, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`);
const denyEverywhere = (prefix: string, tail = '') => `(deny file-read* (regex #"^(/[sS][yY][sS][tT][eE][mM]/[vV][oO][lL][uU][mM][eE][sS]/[dD][aA][tT][aA])?${anyCase(prefix)}${tail}"))`;

export function sandboxProfile(o: { writable: string; readable: string[]; hidden: string[]; exec?: string[]; execDirs?: string[]; home?: string }): string {
  const home = real(o.home ?? homedir());
  return [
    '(version 1)', '(allow default)', '(deny network*)', '(deny process-fork)',
    '(deny file-write*)', '(allow file-write* (literal "/dev/null"))', `(allow file-write* (subpath ${quoted(o.writable)}))`,
    '(deny file-read-data)', ...SYSTEM.map((d) => `(allow file-read-data (subpath "${d}"))`), '(allow file-read-data (literal "/"))',
    ...o.readable.map((d) => `(allow file-read-data (subpath ${quoted(d)}))`),
    '(deny process-exec)', ...['/usr/bin', '/bin', '/Library/Developer', '/Applications/Xcode.app'].map((d) => `(allow process-exec (subpath "${d}"))`),
    ...(o.exec ?? []).map((f) => `(allow process-exec (literal ${quoted(f)}))`), ...(o.execDirs ?? []).map((d) => `(allow process-exec (subpath ${quoted(d)}))`), ...NO_EXEC.map((f) => `(deny process-exec (literal "${f}"))`),
    '(deny mach-lookup (global-name "com.apple.coreservices.launchservicesd"))', '(deny mach-lookup (global-name-regex #"^com\\.apple\\.lsd\\."))',
    denyEverywhere(`${home}/crow-`), '(deny file-read* (regex #"/\\.[eE][nN][vV][^/]*$"))',
    ...o.hidden.flatMap((d) => [`(deny file-read* (subpath ${quoted(d)}))`, denyEverywhere(real(d), '(/|$)')]),
  ].join('');
}

export function commandProblems(command: string[], pins: Record<string, string> | undefined): string[] {
  const out: string[] = [];
  if (!isAbsolute(command[0] ?? '')) out.push('the verifier\'s interpreter is not an absolute path');
  if (!pins) return out;
  const pinned = Object.keys(pins);
  for (const x of command.slice(1)) {
    if (x.startsWith('-') && !x.includes('/')) continue;
    if (!isAbsolute(x)) {
      if (x.includes('/') || SCRIPT.test(x)) out.push(`the verifier names ${printable(x, 60)} by a relative path`);
      continue;
    }
    if (pinned.includes(x)) continue;
    if (pinned.some((f) => within(f, x))) continue;
    out.push(`the verifier runs ${printable(basename(x), 60)}, which is not pinned`);
  }
  return out;
}

export function pinProblems(pins: Record<string, string> | undefined): string[] {
  return Object.entries(pins ?? {}).flatMap(([file, want]) => {
    let st;
    try {
      st = lstatSync(file);
    } catch {
      return [`${basename(file)} is missing`];
    }
    if (!st.isFile()) return [`${basename(file)} is not a regular file`];
    const got = createHash('sha256').update(readFileSync(file)).digest('hex');
    return got === want ? [] : [`${basename(file)} changed since the owner pinned it`];
  });
}

function copyPinned(pins: Record<string, string>, into: string): { map: Map<string, string>; problems: string[] } {
  const map = new Map<string, string>();
  const problems: string[] = [];
  for (const [file, want] of Object.entries(pins)) {
    let st;
    try {
      st = lstatSync(file);
    } catch {
      problems.push(`${basename(file)} is missing`);
      continue;
    }
    if (!st.isFile() || st.size > 50_000_000) {
      problems.push(`${basename(file)} is not a regular file`);
      continue;
    }
    const bytes = readFileSync(file);
    if (createHash('sha256').update(bytes).digest('hex') !== want) {
      problems.push(`${basename(file)} changed since the owner pinned it`);
      continue;
    }
    const copy = join(into, file);
    mkdirSync(dirname(copy), { recursive: true, mode: 0o700 });
    writeFileSync(copy, bytes, { mode: 0o500, flag: 'wx' });
    map.set(file, copy);
  }
  return { map, problems };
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

function lstatExists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

export async function verifyWork(task: Task, o: { workFile: string; orderText?: string; dir: string; hidden: string[]; platform?: string }): Promise<Verified> {
  if (!task.verify) return { ran: false, valid: false, summary: 'no verifier is set' };
  if ((o.platform ?? process.platform) !== 'darwin') return { ran: false, valid: false, summary: 'not run: the verifier runs only inside the macOS sandbox' };
  const bad = commandProblems(task.verify.command, task.verify.pins);
  if (bad.length) return { ran: false, valid: false, summary: `not run: ${printable(bad.join('; '))}` };
  const root = mkdtempSync(join(tmpdir(), 'crow-verify-'));
  try {
    const files = join(root, 'files'), input = join(root, 'in'), out = join(root, 'out');
    for (const d of [files, input, out]) mkdirSync(d, { mode: 0o700 });
    let command = [...task.verify.command];
    if (task.verify.pins) {
      const c = copyPinned(task.verify.pins, files);
      if (c.problems.length) return { ran: false, valid: false, summary: `not run: ${printable(c.problems.join('; '))}` };
      command = command.map((x, i) => (i === 0 ? x : c.map.get(x) ?? (isAbsolute(x) && [...c.map.keys()].some((f) => within(f, x)) ? join(files, x) : x)));
    }
    const work = join(input, 'work');
    copyFileSync(o.workFile, work);
    const args = [work];
    if (o.orderText !== undefined) {
      const orderFile = join(input, 'order.json');
      writeFileSync(orderFile, o.orderText, { mode: 0o600, flag: 'wx' });
      args.push(orderFile);
    }
    const hidden = o.hidden;
    const interp = real(command[0]!);
    const own = [dirname(dirname(interp)), ...command.slice(1).filter((x) => isAbsolute(x) && !within(real(x), real(root)) && existsSync(x)).map((x) => (lstatSync(x).isDirectory() ? x : dirname(x)))].filter((d) => safeReadable(d, { hidden }));
    const install = dirname(dirname(interp));
    const profile = sandboxProfile({ writable: out, readable: [root, ...own], hidden, exec: [interp], execDirs: safeReadable(install, { hidden }) ? [install] : [] });
    const r = await new Promise<{ code: number | null; stdout: string }>((done) => {
      const child = spawn('/usr/bin/sandbox-exec', ['-p', profile, ...command, ...args, out], { cwd: root, env: { PATH: '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin', LANG: 'en_US.UTF-8', HOME: root }, stdio: ['ignore', 'pipe', 'ignore'] });
      let stdout = '';
      child.stdout.on('data', (d: Buffer) => { if (stdout.length < 8_000_000) stdout += d.toString('utf8'); });
      const timer = setTimeout(() => child.kill('SIGKILL'), task.verify!.timeoutSec * 1000);
      child.on('close', (code) => { clearTimeout(timer); done({ code, stdout }); });
      child.on('error', () => { clearTimeout(timer); done({ code: null, stdout }); });
    });
    const v = readVerdict(r.stdout, r.code);
    if (!v.series) return { ran: true, valid: v.valid, summary: v.summary };
    const chart = join(o.dir, 'verify-chart.png');
    if (lstatExists(chart)) unlinkSync(chart);
    writeFileSync(chart, lineChart(v.series), { mode: 0o600, flag: 'wx' });
    return { ran: true, valid: v.valid, summary: v.summary, chart, legend: v.series.names.map((name, i) => ({ name, color: COLORS[i]![0] })) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

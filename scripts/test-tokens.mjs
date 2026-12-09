import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { load } from './test-classes.mjs';

export const PRICE = {
  'claude-fable-5-2': [8, 40, 0.2],
  'claude-fable-5-1': [10, 50, 1],
  'claude-fable-5': [10, 50, 1],
  'claude-opus-5-5': [4, 20, 0.2],
  'claude-opus-5': [5, 25, 0.5],
  'claude-opus-4': [5, 25, 0.5],
  'claude-sonnet-5-5': [2, 10, 0.1],
  'claude-sonnet-5': [2, 10, 0.2],
  'claude-sonnet-4': [3, 15, 0.3],
  'claude-haiku-5-5': [0.1, 0.5, 0.01],
  'claude-haiku-4-5': [1, 5, 0.1],
};
const FALLBACK_PRICE = PRICE['claude-opus-5'];

const PATH_TOKEN = /(?:[\w.@~-]*\/)*[\w.@*-]*\.(?:test\.(?:ts|tsx|mjs|js)|t\.sol|expect\.md|scenario\.ya?ml|tsx?|mjs|cjs|js|sol|md|ya?ml|json|tla|cfg|toml|csv|txt)\b|(?:[\w.@~-]*\/)*(?:contracts\/test|fixtures\/scenarios|formal|tests)(?:\/[\w.@*-]+)*/g;
const RUN_TEST = /\b(?:vitest|forge\s+(?:test|coverage)|pnpm\s+(?:-s\s+|run\s+|exec\s+|-w\s+|--silent\s+)*(?:test|t|near|verify|snap)(?=\s|$|;|&|\|)|node\s+(?:--[\w-]+\s+)*--test\b|oracle-gaps|mutate\.mjs|formal\/check\.sh)/;
const RUN_CHECK = /\b(?:pnpm\s+(?:-s\s+|run\s+|exec\s+)*(?:typecheck|lint|build|validate:spec|precheck|demo)\b|tsc\b|eslint\b|forge\s+build|site\/(?:build|check)\.mjs)/;
const PUSH = /(?:^|[;&|]\s*)git\s+(?:-C\s+\S+\s+)?push\b/;
const CI_POLL = /\bgh\s+(?:run\s+(?:view|watch|list)|pr\s+checks|pr\s+view[^|;&]*(?:statusCheckRollup|checks))|\bgh\s+api\s+[^|;&]*(?:actions\/|check-runs|check-suites)/;
const GH_GIT = /(?:^|[;&|]\s*)(?:gh|git)\s/;
const WRITE = /(?:sed\s+-i|perl\s+-\w*i|>>?\s*(?!\/dev\/null|&)[^\s&|;<>]+\.\w+|<<-?\s*['"\\]?\w+|\btee\s|git\s+(?:mv|rm|apply|restore|checkout\s+--)|(?:^|[;&|]\s*)(?:mv|rm|cp)\s)/;
const CD = /(?:^|[;&]\s*)cd\s+("?)([^\s"&;]+)\1/;
const TASK = /(?:^|[^\w-])[Tt]-(\d{3,4})(?![\d])/;

export const BUCKETS = ['test:run', 'test:read', 'test:write', 'mixed', 'src', 'docs', 'check', 'push', 'ci:poll', 'gh/git', 'web', 'outside', 'talk', 'other'];

export function encodeProject(path) {
  return path.replace(/[/.]/g, '-');
}

export function makeLocator(repos) {
  const roots = repos.map((r) => ({ ...r, root: normalize(r.root).replace(/\/$/, '') }));
  return function locate(p, cwd) {
    if (typeof p !== 'string' || !p) return null;
    if (p.startsWith('~/')) p = join(homedir(), p.slice(2));
    const abs = isAbsolute(p) ? normalize(p) : cwd ? normalize(join(cwd, p)) : null;
    if (!abs) return null;
    for (const r of roots) {
      if (abs !== r.root && !abs.startsWith(r.root + '/')) continue;
      let rel = abs === r.root ? '' : abs.slice(r.root.length + 1);
      const wt = rel.match(/^(?:\.claude\/worktrees|\.worktrees)\/[^/]+(?:\/(.*))?$/);
      if (wt) rel = wt[1] ?? '';
      if (/^(?:reports|node_modules)(?:\/|$)/.test(rel)) return { repo: 'outside', rel };
      return { repo: r.name, rel };
    }
    return { repo: 'outside', rel: abs };
  };
}

export function kindOf(loc, classOf) {
  if (!loc || loc.repo === 'outside') return 'outside';
  const fn = classOf[loc.repo];
  const cls = fn ? fn(loc.rel) : null;
  if (cls) return `test.${cls}`;
  if (!fn && /(?:^|\/)tests?\/|\.test\.(?:ts|tsx|mjs|js)$|\.t\.sol$/.test(loc.rel)) return 'test.unclassed';
  if (/\.md$/.test(loc.rel) || /^docs(?:\/|$)/.test(loc.rel)) return 'docs';
  if (/\.(?:ts|tsx|mjs|cjs|js|sol)$/.test(loc.rel)) return 'src';
  return 'other';
}

export function categorize(tool, input, cwd, locate, classOf) {
  input = input ?? {};
  if (tool === 'Read' || tool === 'Edit' || tool === 'Write' || tool === 'MultiEdit' || tool === 'NotebookEdit') {
    const k = kindOf(locate(input.file_path ?? input.notebook_path, cwd), classOf);
    const verb = tool === 'Read' ? 'read' : 'write';
    return k.startsWith('test.') ? { bucket: `test:${verb}`, cls: k.slice(5) } : { bucket: k === 'outside' ? 'outside' : k };
  }
  if (tool === 'Bash') {
    const cmd = typeof input.command === 'string' ? input.command : '';
    if (RUN_TEST.test(cmd)) return { bucket: 'test:run' };
    if (CI_POLL.test(cmd)) return { bucket: 'ci:poll' };
    if (PUSH.test(cmd)) return { bucket: 'push' };
    if (RUN_CHECK.test(cmd)) return { bucket: 'check' };
    const cd = cmd.match(CD);
    const base = cd ? (isAbsolute(cd[2]) ? cd[2] : join(cwd ?? '/', cd[2])) : cwd;
    const kinds = [...new Set((cmd.match(PATH_TOKEN) ?? []).map((t) => kindOf(locate(t, base), classOf)))].filter((k) => k !== 'outside');
    const tests = kinds.filter((k) => k.startsWith('test.'));
    const verb = WRITE.test(cmd) ? 'write' : 'read';
    if (tests.length && !kinds.includes('src')) return { bucket: `test:${verb}`, cls: tests[0].slice(5) };
    if (tests.length) return { bucket: 'mixed', cls: tests[0].slice(5) };
    if (GH_GIT.test(cmd)) return { bucket: 'gh/git' };
    if (kinds.includes('src')) return { bucket: 'src' };
    if (kinds.includes('docs')) return { bucket: 'docs' };
    return { bucket: 'other' };
  }
  if (tool === 'WebFetch' || tool === 'WebSearch') return { bucket: 'web' };
  if (tool === 'Grep' || tool === 'Glob') {
    const k = kindOf(locate(input.path ?? cwd, cwd), classOf);
    return k.startsWith('test.') ? { bucket: 'test:read', cls: k.slice(5) } : { bucket: 'other' };
  }
  return { bucket: 'other' };
}

export function priceOf(model) {
  if (!model) return FALLBACK_PRICE;
  const key = Object.keys(PRICE).find((k) => model.startsWith(k));
  return key ? PRICE[key] : FALLBACK_PRICE;
}

export function costOf(model, u) {
  const [inp, out, read] = priceOf(model);
  const w1h = u.w1h ?? 0, w5m = Math.max(0, (u.cw ?? 0) - w1h);
  return (u.in * inp + w5m * inp * 1.25 + w1h * inp * 2 + u.cr * read + u.out * out) / 1e6;
}

export function taskOf(text) {
  const m = typeof text === 'string' ? text.match(TASK) : null;
  return m ? `T-${m[1].padStart(3, '0')}` : null;
}

export async function readTranscript(file, { locate, classOf, since = 0 }) {
  const calls = new Map();
  const branches = new Map();
  const rl = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.includes('"type":"assistant"')) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const msg = o.message;
    if (o.type !== 'assistant' || !msg?.id) continue;
    const ts = Date.parse(o.timestamp ?? '');
    if (Number.isFinite(ts) && ts < since) continue;
    if (o.gitBranch) branches.set(o.gitBranch, (branches.get(o.gitBranch) ?? 0) + 1);
    let c = calls.get(msg.id);
    if (!c) { c = { model: msg.model, u: { in: 0, cw: 0, w1h: 0, cr: 0, out: 0 }, cats: [] }; calls.set(msg.id, c); }
    const u = msg.usage ?? {};
    c.u.in = Math.max(c.u.in, u.input_tokens ?? 0);
    c.u.cw = Math.max(c.u.cw, u.cache_creation_input_tokens ?? 0);
    c.u.w1h = Math.max(c.u.w1h, u.cache_creation?.ephemeral_1h_input_tokens ?? 0);
    c.u.cr = Math.max(c.u.cr, u.cache_read_input_tokens ?? 0);
    c.u.out = Math.max(c.u.out, u.output_tokens ?? 0);
    if (Array.isArray(msg.content)) for (const b of msg.content) if (b?.type === 'tool_use') c.cats.push(categorize(b.name, b.input, o.cwd, locate, classOf));
  }
  const tally = emptyTally();
  for (const c of calls.values()) addCall(tally, c);
  const branch = [...branches].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  return { tally, branch };
}

export function emptyTally() {
  return { calls: 0, cost: 0, tokens: 0, bucket: {}, cls: {}, count: {} };
}

export function addCall(t, c) {
  const cost = costOf(c.model, c.u);
  t.calls += 1;
  t.cost += cost;
  t.tokens += c.u.in + c.u.cw + c.u.cr + c.u.out;
  const cats = c.cats.length ? c.cats : [{ bucket: 'talk' }];
  for (const k of cats) {
    const share = cost / cats.length;
    t.bucket[k.bucket] = (t.bucket[k.bucket] ?? 0) + share;
    t.count[k.bucket] = (t.count[k.bucket] ?? 0) + 1;
    if (k.cls) {
      const w = k.bucket === 'mixed' ? share / 2 : share;
      t.cls[k.cls] = (t.cls[k.cls] ?? 0) + w;
    }
  }
}

export function mergeTally(a, b) {
  a.calls += b.calls; a.cost += b.cost; a.tokens += b.tokens;
  for (const f of ['bucket', 'cls', 'count']) for (const [k, v] of Object.entries(b[f])) a[f][k] = (a[f][k] ?? 0) + v;
  return a;
}

export function testShare(t) {
  if (!t.cost) return { total: 0, run: 0, read: 0, write: 0 };
  const b = (k) => t.bucket[k] ?? 0;
  const run = b('test:run'), read = b('test:read') + b('mixed') / 4, write = b('test:write') + b('mixed') / 4;
  return { total: (run + read + write) / t.cost, run: run / t.cost, read: read / t.cost, write: write / t.cost };
}

export function isTaskSession(t) {
  return (t.count['src'] ?? 0) + (t.count['test:write'] ?? 0) + (t.count['mixed'] ?? 0) > 0 && (t.count['test:run'] ?? 0) > 0;
}

function walk(dir, out, since) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out, since);
    else if (e.name.endsWith('.jsonl') && statSync(p).mtimeMs >= since) out.push(p);
  }
}

function metaTask(file) {
  const meta = file.replace(/\.jsonl$/, '.meta.json');
  if (!existsSync(meta)) return null;
  try { return taskOf(JSON.parse(readFileSync(meta, 'utf8')).description); } catch { return null; }
}

export async function collect({ projects, repos, since }) {
  const locate = makeLocator(repos);
  const classOf = {};
  for (const r of repos) {
    const at = r.classes ?? r.root;
    if (existsSync(join(at, 'ci', 'test-classes.txt'))) classOf[r.name] = load(at).classOf;
  }
  const prefixes = repos.map((r) => encodeProject(r.root));
  const files = [];
  for (const d of readdirSync(projects)) if (prefixes.some((p) => d === p || d.startsWith(p + '-'))) walk(join(projects, d), files, since);
  const sessions = new Map();
  for (const f of files) {
    const m = f.match(/\/([0-9a-f-]{36})(?:\.jsonl|\/subagents\/.+)$/);
    const id = m ? m[1] : f;
    const s = sessions.get(id) ?? { id, parts: [] };
    sessions.set(id, s);
    const { tally, branch } = await readTranscript(f, { locate, classOf, since });
    s.parts.push({ tally, branch, task: f.includes('/subagents/') ? metaTask(f) : null, main: !f.includes('/subagents/') });
  }
  const rows = [];
  for (const s of sessions.values()) {
    const main = s.parts.find((p) => p.main);
    const sessionTask = taskOf(main?.branch ?? s.parts[0]?.branch);
    for (const p of s.parts) if (p.tally.calls) rows.push({ session: s.id, task: p.task ?? sessionTask, tally: p.tally });
  }
  return rows;
}

function quantile(xs, q) {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : NaN;
}

export function summarize(rows) {
  const bySession = new Map(), byTask = new Map(), all = emptyTally();
  for (const r of rows) {
    mergeTally(all, r.tally);
    bySession.set(r.session, mergeTally(bySession.get(r.session) ?? emptyTally(), r.tally));
    if (r.task) byTask.set(r.task, mergeTally(byTask.get(r.task) ?? emptyTally(), r.tally));
  }
  const taskSessions = [...bySession.values()].filter(isTaskSession);
  const pooled = taskSessions.reduce((a, t) => mergeTally(a, t), emptyTally());
  const shares = taskSessions.map((t) => testShare(t).total);
  return {
    sessions: bySession.size,
    taskSessions: taskSessions.length,
    pooled: { cost: pooled.cost, ...testShare(pooled), cls: Object.fromEntries(Object.entries(pooled.cls).map(([k, v]) => [k, pooled.cost ? v / pooled.cost : 0])) },
    p50: quantile(shares, 0.5),
    p90: quantile(shares, 0.9),
    all: { cost: all.cost, ...testShare(all) },
    tasks: [...byTask].map(([task, t]) => ({ task, cost: t.cost, calls: t.calls, ...testShare(t), evidence: t.cost ? (t.cls.evidence ?? 0) / t.cost : 0 })).sort((a, b) => b.cost - a.cost),
  };
}

const pct = (x) => (Number.isFinite(x) ? `${(100 * x).toFixed(1)}%` : 'n/a');

export function render(s, { days, top = 20 }) {
  const lines = [];
  lines.push(`Tests' share of task-session token cost, last ${days} days: ${pct(s.pooled.total)} (run ${pct(s.pooled.run)}, read ${pct(s.pooled.read)}, write ${pct(s.pooled.write)}); per session p50 ${pct(s.p50)}, p90 ${pct(s.p90)}; ${s.taskSessions} task sessions of ${s.sessions}. Target: under 2%.`);
  lines.push(`By class, share of task-session cost: ${Object.entries(s.pooled.cls).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${pct(v)}`).join(', ') || 'none'}.`);
  lines.push(`All sessions: test share ${pct(s.all.total)} of $${s.all.cost.toFixed(2)} at list price.`);
  lines.push('');
  lines.push('task     cost $   calls   tests     run    read   write  evidence');
  for (const t of s.tasks.slice(0, top)) lines.push(`${t.task.padEnd(7)} ${t.cost.toFixed(2).padStart(7)} ${String(t.calls).padStart(7)} ${pct(t.total).padStart(7)} ${pct(t.run).padStart(7)} ${pct(t.read).padStart(7)} ${pct(t.write).padStart(7)} ${pct(t.evidence).padStart(9)}`);
  return lines.join('\n');
}

function mainRoot(here) {
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: here, encoding: 'utf8' }).trim();
  return dirname(common);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const opt = (name, d) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : d; };
  const here = fileURLToPath(new URL('..', import.meta.url));
  const days = Number(opt('--days', '7'));
  const repos = [{ name: 'holdback', root: mainRoot(here), classes: here }];
  for (let i = 0; i < args.length; i++) if (args[i] === '--repo') { const [name, root] = args[i + 1].split('='); repos.push({ name, root }); }
  if (!Number.isFinite(days) || days <= 0 || repos.some((r) => !r.name || !r.root)) {
    console.error('usage: node scripts/test-tokens.mjs [--days 7] [--repo <name>=<checkout>]... [--projects <dir>] [--json] [--top 20]');
    process.exit(2);
  }
  const since = Date.now() - days * 86400e3;
  const projects = opt('--projects', join(homedir(), '.claude', 'projects'));
  const summary = summarize(await collect({ projects, repos, since }));
  if (args.includes('--json')) console.log(JSON.stringify({ days, repos: repos.map((r) => r.name), ...summary }));
  else console.log(render(summary, { days, top: Number(opt('--top', '20')) }));
}

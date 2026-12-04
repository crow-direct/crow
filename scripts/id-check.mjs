import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const TASKS = join(root, 'docs', 'tasks');
const T_ID = /(?<![A-Za-z0-9])T-(\d{3,4})(?![0-9])/gi;
const FILE_ID = /^(T-\d{3,4})(?![0-9])/i;
export const FIRST_WITH_ROW = 402;
export const NO_TASK = 'names no task: put its ID in the branch (t-405-…), the title or a "Closes" line, or write "no ticket" in the body';
export const ROW_LINE = /^- \*\*Roadmap rows?:\*\*[ \t]*(.*)$/im;
export const ROW_SHAPE = /^(?:T-\d{3,4}|[A-Z]{1,2}\d{1,3}[a-z]?)$/;
const HOW = 'with the row\'s ID from the roadmap, several separated by commas, or "none" for work with no row';

export function taskIds(dir = TASKS) {
  return new Set(existsSync(dir) ? readdirSync(dir).map((f) => FILE_ID.exec(f)?.[1]?.toUpperCase()).filter(Boolean) : []);
}

export function rowLine(value) {
  const v = String(value ?? '').trim();
  if (/^none\b/i.test(v)) return { ok: true, none: true, ids: [] };
  let bare = v, prev;
  do { prev = bare; bare = bare.replace(/\([^()]*\)/g, ''); } while (bare !== prev);
  const items = bare.split(/,|\band\b/).map((x) => x.trim()).filter(Boolean);
  return items.length && items.every((x) => ROW_SHAPE.test(x)) ? { ok: true, none: false, ids: items } : { ok: false, none: false, ids: [] };
}

export function rowProblems(id, dir = TASKS) {
  if (Number(id.slice(2)) < FIRST_WITH_ROW || !existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.startsWith(`${id}-`) || f === `${id}.md`).flatMap((f) => {
    const head = readFileSync(join(dir, f), 'utf8').split(/^## /m)[0];
    const m = ROW_LINE.exec(head);
    const file = `docs/tasks/${f}`;
    const count = head.match(new RegExp(ROW_LINE.source, 'gim'))?.length ?? 0;
    if (count > 1) return [`${id}'s task file ${file} has ${count} "Roadmap row:" lines in its header: keep one, ${HOW}`];
    if (!m) return [`${id}'s task file ${file} names no roadmap row: add the line "- **Roadmap row:** N70" to its header, above "## Intent", ${HOW}`];
    if (!rowLine(m[1]).ok) return [`${id}'s task file ${file} has a "Roadmap row:" line that is not a list of row IDs or "none": write "- **Roadmap row:** N70", ${HOW}`];
    return [];
  });
}

export const KNOWN_DUPLICATES = Object.freeze({ 'T-427': Object.freeze(['T-427-buyer-path-headroom.md', 'T-427-demo-refresh.md']) });
export const RESERVE = 'a task number has one task file: reserve a new number from a crow-private checkout with node roadmap/ids.mjs reserve "<short title>" --repo holdback, then rename the newer file to it';

export function duplicateProblems(dir = TASKS) {
  if (!existsSync(dir)) return [];
  const by = new Map();
  for (const f of readdirSync(dir).filter((x) => /^T-\d{3,4}(?:-.*)?\.md$/i.test(x)).sort()) {
    const id = FILE_ID.exec(f)[1].toUpperCase();
    by.set(id, [...(by.get(id) ?? []), f]);
  }
  const out = [];
  for (const [id, files] of by) {
    if (files.length < 2) continue;
    const known = KNOWN_DUPLICATES[id];
    if (known && files.length === known.length && files.every((f) => known.includes(f))) continue;
    out.push(`${id} has ${files.length} task files (${files.map((f) => `docs/tasks/${f}`).join(', ')}): ${RESERVE}`);
  }
  return out;
}

export const FIRST_TAGGED = 686;
export const TAG_REMOTE = 'https://github.com/rafaeldavid/crow.git';
export const tagMissing = (id) => `has no task/${id} tag on rafaeldavid/crow, so nobody reserved its number: take a number from a crow-private checkout with node roadmap/ids.mjs reserve "<short title>" --repo holdback --by <session>, which pushes the tag, then rename the file to it`;

export function remoteTags(remote = TAG_REMOTE) {
  const out = execFileSync('git', ['ls-remote', '--tags', '--refs', remote, 'refs/tags/task/*'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 });
  return new Set(out.split('\n').map((l) => /\trefs\/tags\/task\/(T-\d{3,4})$/.exec(l)?.[1]).filter(Boolean));
}

export function tagProblems(dir = TASKS, readTags = remoteTags) {
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir).filter((f) => /\.md$/i.test(f)).map((f) => ({ f, id: FILE_ID.exec(f)?.[1]?.toUpperCase() })).filter((x) => x.id && Number(x.id.slice(2)) >= FIRST_TAGGED).sort((a, b) => a.f.localeCompare(b.f));
  if (!files.length) return [];
  let tags;
  try { tags = readTags(); } catch (e) {
    return [`could not read the task/ tags from ${TAG_REMOTE} (${String(e.stderr ?? e.message).split('\n').find((l) => l.trim()) ?? 'no reason given'}), so the check cannot tell whether ${files.map((x) => x.id).join(', ')} were reserved`];
  }
  return files.filter((x) => !tags.has(x.id)).map((x) => `docs/tasks/${x.f} ${tagMissing(x.id)}`);
}

export const uncommented = (text) => String(text ?? '').replace(/<!--[\s\S]*?-->/g, ' ');
export function checkPr({ title = '', branch = '', body: raw = '' } = {}, ids = taskIds(), dir = TASKS) {
  const body = uncommented(raw);
  const named = [...new Set([...`${branch} ${title} ${body}`.matchAll(T_ID)].map((m) => `T-${m[1]}`))].filter((id) => ids.has(id));
  if (named.length) {
    const problems = named.flatMap((id) => rowProblems(id, dir));
    return problems.length ? { ok: false, ids: named, reason: problems.join('; ') } : { ok: true, ids: named, reason: `names ${named.join(', ')}, and each task file names its roadmap row or says none` };
  }
  if (/\bno ticket\b/i.test(`${title} ${body}`)) return { ok: true, ids: [], reason: 'says "no ticket"' };
  return { ok: false, ids: [], reason: NO_TASK };
}

export function runCheck(pr, dir = TASKS, readTags = remoteTags) {
  const found = [...duplicateProblems(dir), ...tagProblems(dir, readTags)];
  const r = checkPr(pr, taskIds(dir), dir);
  if (!found.length) return r;
  return { ok: false, ids: r.ids, reason: [...found, ...(r.ok ? [] : [r.reason])].join('; ') };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  let pr = { title: opt('--title') ?? '', branch: opt('--branch') ?? '', body: opt('--body') ?? '' };
  if (!opt('--title') && process.env.GITHUB_EVENT_PATH) {
    const ev = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')).pull_request ?? {};
    pr = { title: ev.title ?? '', branch: ev.head?.ref ?? '', body: ev.body ?? '' };
  }
  const r = runCheck(pr);
  console.log(`ID check: ${r.ok ? 'pass' : 'fail'}: ${r.reason}`);
  if (!r.ok) process.exit(1);
}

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
export const TAG_REPO = process.env.GITHUB_REPOSITORY || 'crow-direct/crow';
export const remoteTags = () => new Set(execFileSync('git', ['ls-remote', '--refs', `https://github.com/${TAG_REPO}.git`, 'refs/tags/task/*'], { encoding: 'utf8' }).match(/T-\d{3,4}$/gm));
export function tagProblems(dir = TASKS, readTags = remoteTags) {
  const ids = [...taskIds(dir)].filter((id) => Number(id.slice(2)) >= FIRST_TAGGED).sort();
  const tags = ids.length ? readTags() : new Set();
  return ids.filter((id) => !tags.has(id)).map((id) => `${id} has no task/${id} tag on ${TAG_REPO}: reserve a number with node roadmap/ids.mjs reserve "<short title>" --repo holdback, which pushes the tag, and rename the file to it`);
}

export const uncommented = (text) => String(text ?? '').replace(/<!--[\s\S]*?-->/g, ' ');
export const DEPENDABOT = 'dependabot[bot]';
export const DEPENDABOT_PASS = 'a Dependabot pull request (author dependabot[bot], branch dependabot/…): no ticket';
export function checkPr({ title = '', branch = '', body: raw = '', author = '' } = {}, ids = taskIds(), dir = TASKS) {
  if (author === DEPENDABOT && branch.startsWith('dependabot/')) return { ok: true, ids: [], reason: DEPENDABOT_PASS };
  const body = uncommented(raw);
  const named = [...new Set([...`${branch} ${title} ${body}`.matchAll(T_ID)].map((m) => `T-${m[1]}`))].filter((id) => ids.has(id));
  if (named.length) {
    const problems = named.flatMap((id) => rowProblems(id, dir));
    return problems.length ? { ok: false, ids: named, reason: problems.join('; ') } : { ok: true, ids: named, reason: `names ${named.join(', ')}, and each task file names its roadmap row or says none` };
  }
  if (/\bno ticket\b/i.test(`${title} ${body}`)) return { ok: true, ids: [], reason: 'says "no ticket"' };
  return { ok: false, ids: [], reason: NO_TASK };
}

export function knownIds(pr, dir = TASKS, readTags = remoteTags) {
  const files = taskIds(dir);
  const named = [...new Set([...`${pr.branch ?? ''} ${pr.title ?? ''} ${uncommented(pr.body ?? '')}`.matchAll(T_ID)].map((m) => `T-${m[1]}`))];
  const untagged = named.filter((id) => !files.has(id) && Number(id.slice(2)) >= FIRST_TAGGED);
  const tags = untagged.length ? readTags() : new Set();
  return new Set([...files, ...named.filter((id) => files.has(id) || Number(id.slice(2)) < FIRST_TAGGED || tags.has(id))]);
}

export function runCheck(pr, dir = TASKS, readTags = remoteTags) {
  const found = [...duplicateProblems(dir), ...tagProblems(dir, readTags)];
  const r = checkPr(pr, knownIds(pr, dir, readTags), dir);
  if (!found.length) return r;
  return { ok: false, ids: r.ids, reason: [...found, ...(r.ok ? [] : [r.reason])].join('; ') };
}

export const MERGE_GROUP = 'a merge group: each pull request in it passed this check on its own, and the task files have no duplicate number or missing tag';
export function runMergeGroup(dir = TASKS, readTags = remoteTags) {
  const found = [...duplicateProblems(dir), ...tagProblems(dir, readTags)];
  return found.length ? { ok: false, ids: [], reason: found.join('; ') } : { ok: true, ids: [], reason: MERGE_GROUP };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  let pr = { title: opt('--title') ?? '', branch: opt('--branch') ?? '', body: opt('--body') ?? '', author: opt('--author') ?? '' };
  if (!opt('--title') && process.env.GITHUB_EVENT_PATH) {
    const ev = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')).pull_request ?? {};
    pr = { title: ev.title ?? '', branch: ev.head?.ref ?? '', body: ev.body ?? '', author: ev.user?.login ?? '' };
  }
  const r = process.env.GITHUB_EVENT_NAME === 'merge_group' && !opt('--title') ? runMergeGroup() : runCheck(pr);
  console.log(`ID check: ${r.ok ? 'pass' : 'fail'}: ${r.reason}`);
  if (!r.ok) process.exit(1);
}

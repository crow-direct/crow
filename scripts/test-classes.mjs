import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CLASSES = ['evidence', 'spec', 'guard', 'working'];
const KINDS = new Set(['test', ...CLASSES]);
const TEST_PATH = /[\w./@-]+\.(?:test\.(?:ts|tsx|mjs|js)|t\.sol)\b/g;

export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

export function parseRules(text) {
  const rules = [];
  text.split('\n').forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const parts = line.split(/\s+/);
    const named = parts[1] === 'named-in';
    const [kind, glob] = named ? [parts[0], parts[2]] : parts;
    if (!KINDS.has(kind) || !glob || parts.length !== (named ? 3 : 2) || (named && kind === 'test')) {
      throw new Error(`ci/test-classes.txt line ${i + 1}: write "<kind> <glob>" or "<class> named-in <glob>", kinds: ${[...KINDS].join(', ')}`);
    }
    rules.push({ kind, glob, named, re: globToRegExp(glob) });
  });
  return rules;
}

export function namedPaths(docs) {
  const named = new Set();
  for (const text of docs) for (const m of text.matchAll(TEST_PATH)) named.add(m[0].replace(/^\.\//, ''));
  return named;
}

export function classify(path, rules, named = new Map()) {
  if (!rules.some((r) => r.kind === 'test' && r.re.test(path))) return null;
  for (const r of rules) {
    if (r.kind === 'test') continue;
    if (r.named ? named.get(r.glob)?.has(path) : r.re.test(path)) return r.kind;
  }
  return 'working';
}

export function load(root, files = tracked(root)) {
  const rules = parseRules(readFileSync(join(root, 'ci', 'test-classes.txt'), 'utf8'));
  const named = new Map();
  for (const r of rules.filter((x) => x.named)) {
    named.set(r.glob, namedPaths(files.filter((f) => r.re.test(f)).map((f) => readFileSync(join(root, f), 'utf8'))));
  }
  return { rules, named, classOf: (path) => classify(path, rules, named) };
}

export function tracked(root) {
  return execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8', maxBuffer: 64e6 }).split('\n').filter(Boolean);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const args = process.argv.slice(2);
  const files = tracked(root);
  const { classOf } = load(root, files);
  if (args[0] === '--summary') {
    const counts = Object.fromEntries(CLASSES.map((c) => [c, 0]));
    for (const f of files) { const c = classOf(f); if (c) counts[c]++; }
    console.log(CLASSES.map((c) => `${c} ${counts[c]}`).join(', '));
  } else if (!args.length) {
    console.error('usage: node scripts/test-classes.mjs <path>... | --summary');
    process.exit(2);
  } else {
    for (const p of args) console.log(`${classOf(relative(root, resolve(p))) ?? 'source'}\t${p}`);
  }
}

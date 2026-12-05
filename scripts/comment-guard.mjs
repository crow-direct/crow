import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import ts from 'typescript';
import { keepReason } from './strip-comments.mjs';

export const CODE = /\.(ts|tsx|mts|cts|js|mjs|cjs|sol)$/;

export const OUT_OF_SCOPE = ['contracts/lib/', 'contracts/test/differential/old/', 'contracts/test/differential/parent/', 'contracts/test/differential/planted/', 'formal/', 'spec/', 'docs/', 'fixtures/', 'config/', 'node_modules/', 'reports/', 'vault/'];

export const SOL_SCOPE = 'contracts/';

export const GENERATED = new Set([
  'packages/settlement/evm/standing-seller-code.ts',
  'examples/seller-worker-pin.mjs',
  'site/home.js',
  'site/try.mjs',
  'site/buy.mjs',
  'site/setup.mjs',
  'site/take.mjs',
  'site/serve.mjs',
  'site/seller-worker.mjs',
  'site/preflight.mjs',
  'site/try-sell.mjs',
  'site/try-judged.mjs',
  'site/try-reclaim.mjs',
]);

export const EMBEDDED_IN_PINNED_BUNDLES = Object.freeze({ 'examples/verify.ts': 4 });

export const SOL_BASELINE_FILE = 'tests/no-comments.sol-baseline.json';

export function inScope(file) {
  if (!CODE.test(file)) return false;
  if (OUT_OF_SCOPE.some((p) => file.startsWith(p)) || file.includes('/node_modules/') || file.includes('/vendor/')) return false;
  if (GENERATED.has(file) || /\.generated\.[cm]?[jt]s$/.test(file)) return false;
  if (file.endsWith('.sol')) return file.startsWith(SOL_SCOPE);
  return !file.startsWith(SOL_SCOPE);
}

export const trackedFiles = (root) => execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(inScope);

const kindFor = (file) => (/\.tsx$/.test(file) ? ts.ScriptKind.TSX : /\.[cm]?js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS);
const isJsDoc = (k) => k >= ts.SyntaxKind.FirstJSDocNode && k <= ts.SyntaxKind.LastJSDocNode;
const NO_TRIVIA = new Set([ts.SyntaxKind.JsxText, ts.SyntaxKind.JsxTextAllWhiteSpaces]);

export function scriptComments(text, file) {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kindFor(file));
  const seen = new Map();
  const visit = (node) => {
    const kids = node.getChildren(sf);
    if (kids.length > 0) {
      for (const k of kids) if (!isJsDoc(k.kind)) visit(k);
      return;
    }
    if (NO_TRIVIA.has(node.kind)) return;
    for (const r of [...(ts.getLeadingCommentRanges(text, node.pos) ?? []), ...(ts.getTrailingCommentRanges(text, node.pos) ?? [])]) seen.set(r.pos, r);
  };
  visit(sf);
  return [...seen.values()].sort((a, b) => a.pos - b.pos).map((r) => ({ pos: r.pos, text: text.slice(r.pos, r.end) }));
}

export function solComments(text) {
  const out = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"' || c === "'") {
      i += 1;
      while (i < text.length && text[i] !== c && text[i] !== '\n') i += text[i] === '\\' ? 2 : 1;
      i += 1;
    } else if (c === '/' && text[i + 1] === '/') {
      const end = text.indexOf('\n', i);
      const stop = end < 0 ? text.length : end;
      out.push({ pos: i, text: text.slice(i, stop) });
      i = stop;
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end < 0 ? text.length : end + 2;
      out.push({ pos: i, text: text.slice(i, stop) });
      i = stop;
    } else i += 1;
  }
  return out;
}

const SOL_DIRECTIVE = /^\/\/\s*(SPDX-License-Identifier|slither-disable|solhint-(disable|enable)|forgefmt:|forge-lint:|forge-config:)/;
const isNatSpec = (comment) => /^\/\/\/(?!\/)/.test(comment) || /^\/\*\*(?!\/)/.test(comment);
export const isInterfaceFile = (file) => /(^|\/)I[A-Z][A-Za-z0-9]*\.sol$/.test(file);

export function solFlagged(text, file) {
  return solComments(text).filter((c) => !SOL_DIRECTIVE.test(c.text) && !(isNatSpec(c.text) && isInterfaceFile(file)));
}

const lineOf = (text, pos) => text.slice(0, pos).split('\n').length;
const preview = (comment) => comment.split('\n')[0].slice(0, 80);

export function scan(root, { files = trackedFiles(root), solBaseline = JSON.parse(readFileSync(`${root}/${SOL_BASELINE_FILE}`, 'utf8')) } = {}) {
  const problems = [];
  const solCounts = {};
  for (const file of files) {
    const text = readFileSync(`${root}/${file}`, 'utf8');
    if (file.endsWith('.sol')) {
      const flagged = solFlagged(text, file);
      if (flagged.length > 0) solCounts[file] = flagged.length;
      const allowed = solBaseline[file] ?? 0;
      if (flagged.length > allowed) {
        const where = flagged.map((c) => lineOf(text, c.pos)).join(', ');
        problems.push(allowed === 0
          ? `${file}:${lineOf(text, flagged[0].pos)}: ${flagged.length} comment(s) outside a NatSpec interface file (lines ${where}); put descriptions in the contract's I*.sol interface`
          : `${file}: ${flagged.length} comments, more than the ${allowed} the reviewed contract had (lines ${where}); a reviewed contract takes no new comments`);
      }
      continue;
    }
    const flagged = scriptComments(text, file).filter((c) => !keepReason(c.text));
    const pinned = EMBEDDED_IN_PINNED_BUNDLES[file] ?? 0;
    if (flagged.length <= pinned) continue;
    for (const c of flagged) problems.push(`${file}:${lineOf(text, c.pos)}: comment ${JSON.stringify(preview(c.text))}${pinned ? ` (site/buy.mjs and site/try.mjs embed this file's ${pinned} older comments; add none)` : ''}`);
  }
  return { files: files.length, problems, solCounts };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const root = process.cwd();
  if (process.argv.includes('--write-sol-baseline')) {
    const { solCounts } = scan(root, { solBaseline: {} });
    writeFileSync(`${root}/${SOL_BASELINE_FILE}`, `${JSON.stringify(Object.fromEntries(Object.entries(solCounts).sort()), null, 2)}\n`);
    console.log(`wrote ${SOL_BASELINE_FILE}: ${Object.keys(solCounts).length} files`);
  } else {
    const t0 = performance.now();
    const { files, problems } = scan(root);
    for (const p of problems) console.log(p);
    console.log(`${problems.length} comment(s) not allowed in ${files} files, ${Math.round(performance.now() - t0)} ms`);
    process.exitCode = problems.length > 0 ? 1 : 0;
  }
}

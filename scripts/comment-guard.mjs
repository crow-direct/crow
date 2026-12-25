import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import ts from 'typescript';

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
  'site/files.mjs',
  'site/verdict.mjs',
  'site/seller-worker.mjs',
  'site/preflight.mjs',
  'site/try-sell.mjs',
  'site/try-judged.mjs',
  'site/try-reclaim.mjs',
]);

export const EMBEDDED_IN_PINNED_BUNDLES = Object.freeze({ 'examples/verify.ts': 4 });

export const SOL_BASELINE_FILE = 'tests/no-comments.sol-baseline.json';

const KEEP = [
  ['triple-slash directive', /^\/\/\/\s*<(reference|amd)/],
  ['eslint directive', /eslint-disable|eslint-enable|^\/[*/]\s*eslint[\s-]|^\/\*\s*(global|globals|exported)\s/],
  ['TypeScript directive', /@ts-(expect-error|ignore|nocheck|check)\b/],
  ['formatter or bundler directive', /prettier-ignore|biome-ignore|oxlint-disable|@vite-ignore|webpack[A-Z]|[#@]__(PURE|NO_SIDE_EFFECTS|INLINE|KEY)__/],
  ['coverage directive', /\b(istanbul|c8|v8)\s+ignore\b/],
  ['licence header', /@license\b|@preserve\b|SPDX-License-Identifier|^\/\*!/],
  ['test or JSX directive', /@vitest-environment|@jsx(ImportSource|Frag|Runtime)?\b/],
  ['source map', /^\/\/[#@]\s*source(Mapping)?URL=/],
  ['phase-one mark', /not in (the )?phase[- ]one|simchain[- ]only/i],
  ['record-copies anchor', /^\/\*\*\n \* Ethereum Sepolia/],
];

export const keepReason = (comment) => KEEP.find(([, re]) => re.test(comment))?.[0] ?? null;

export function inScope(file) {
  if (!CODE.test(file)) return false;
  if (OUT_OF_SCOPE.some((p) => file.startsWith(p)) || file.includes('/node_modules/') || file.includes('/vendor/')) return false;
  if (GENERATED.has(file) || /\.generated\.[cm]?[jt]s$/.test(file)) return false;
  if (file.endsWith('.sol')) return file.startsWith(SOL_SCOPE);
  return !file.startsWith(SOL_SCOPE);
}

export const trackedFiles = (root) => execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(inScope);

const kindFor = (file) => (/\.tsx$/.test(file) ? ts.ScriptKind.TSX : /\.[cm]?js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS);
const LITERALS = new Set([ts.SyntaxKind.StringLiteral, ts.SyntaxKind.NoSubstitutionTemplateLiteral, ts.SyntaxKind.TemplateHead, ts.SyntaxKind.TemplateMiddle, ts.SyntaxKind.TemplateTail, ts.SyntaxKind.RegularExpressionLiteral, ts.SyntaxKind.JsxText]);

function literalEnds(text, file) {
  const sf = ts.createSourceFile(file, text, { languageVersion: ts.ScriptTarget.Latest, jsDocParsingMode: ts.JSDocParsingMode.ParseNone }, false, kindFor(file));
  const ends = new Map();
  const visit = (node) => {
    if (LITERALS.has(node.kind)) ends.set(node.kind === ts.SyntaxKind.JsxText ? node.pos : node.getStart(sf), node.end);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return [...ends].sort((a, b) => a[0] - b[0]);
}

export function scriptComments(text, file) {
  const opener = /\/[/*]/g;
  if (!opener.test(text)) return [];
  const literals = literalEnds(text, file);
  const out = [];
  opener.lastIndex = /^#!.*/.exec(text)?.[0].length ?? 0;
  let next = 0;
  for (let m = opener.exec(text); m; m = opener.exec(text)) {
    while (next < literals.length && literals[next][1] <= m.index) next += 1;
    const inside = literals[next];
    if (inside && inside[0] <= m.index) {
      opener.lastIndex = inside[1];
      continue;
    }
    const line = text.slice(m.index).search(/[\n\r\u2028\u2029]/);
    const close = text.indexOf('*/', m.index + 2);
    const end = m[0] === '//' ? (line < 0 ? text.length : m.index + line) : close < 0 ? text.length : close + 2;
    out.push({ pos: m.index, text: text.slice(m.index, end) });
    opener.lastIndex = end;
  }
  return out;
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

import { readFileSync, writeFileSync } from 'node:fs';
import ts from 'typescript';

export const KEEP = [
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

const kindFor = (file) => (/\.(c|m)?js$/.test(file) ? ts.ScriptKind.JS : file.endsWith('.json') || file.endsWith('.jsonc') ? ts.ScriptKind.JSON : ts.ScriptKind.TS);
const isJsDoc = (k) => k >= ts.SyntaxKind.FirstJSDocNode && k <= ts.SyntaxKind.LastJSDocNode;

function parse(text, file) {
  if (/\.(tsx|jsx)$/.test(file)) throw new Error(`${file}: JSX files are not handled`);
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kindFor(file));
}

function leaves(sf) {
  const out = [];
  const walk = (node) => {
    const kids = node.getChildren(sf);
    if (kids.length === 0) {
      if (node.end > node.pos || node.kind === ts.SyntaxKind.EndOfFileToken) out.push(node);
      return;
    }
    for (const k of kids) if (!isJsDoc(k.kind)) walk(k);
  };
  walk(sf);
  return out;
}

function triviaComments(text, pos) {
  const all = [...(ts.getTrailingCommentRanges(text, pos) ?? []), ...(ts.getLeadingCommentRanges(text, pos) ?? [])];
  const seen = new Set();
  return all.filter((r) => !seen.has(r.pos) && seen.add(r.pos)).sort((a, b) => a.pos - b.pos);
}

export function comments(text, file) {
  const sf = parse(text, file);
  const found = [];
  for (const leaf of leaves(sf)) {
    for (const r of triviaComments(text, leaf.pos)) found.push({ pos: r.pos, end: r.end, text: text.slice(r.pos, r.end) });
  }
  return { sf, found };
}

const OPENERS = new Set(['{', '(', '[']);
const CLOSERS = new Set(['}', ')', ']']);

function splitTrivia(triv, ranges) {
  const items = [];
  let i = 0;
  let r = 0;
  while (i < triv.length) {
    if (r < ranges.length && ranges[r].pos === i) {
      items.push({ t: 'c', s: triv.slice(i, ranges[r].end), keep: ranges[r].keep });
      i = ranges[r].end;
      r += 1;
    } else if (triv[i] === '\n' || (triv[i] === '\r' && triv[i + 1] === '\n')) {
      const s = triv[i] === '\r' ? '\r\n' : '\n';
      items.push({ t: 'nl', s });
      i += s.length;
    } else {
      let j = i;
      while (j < triv.length && triv[j] !== '\n' && !(triv[j] === '\r' && triv[j + 1] === '\n') && !(r < ranges.length && ranges[r].pos === j)) j += 1;
      items.push({ t: 'ws', s: triv.slice(i, j) });
      i = j;
    }
  }
  const lines = [{ items: [], nl: '' }];
  for (const it of items) {
    if (it.t === 'nl') {
      lines[lines.length - 1].nl = it.s;
      lines.push({ items: [], nl: '' });
    } else lines[lines.length - 1].items.push(it);
  }
  return lines;
}

const joinKept = (items) => items.filter((it) => it.t === 'c').map((it) => it.s).join(' ');

export function rewriteTrivia(triv, ranges, { bof, eof, prev, next }) {
  if (!ranges.some((r) => !r.keep)) return triv;
  const lines = splitTrivia(triv, ranges);
  const last = lines.length - 1;
  let dropped = false;
  lines.forEach((line, idx) => {
    if (!line.items.some((it) => it.t === 'c' && !it.keep)) return;
    const left = idx === 0 && !bof;
    const right = idx === last && !eof;
    const kept = joinKept(line.items.filter((it) => it.t !== 'c' || it.keep));
    const removedHasNewline = line.items.some((it) => it.t === 'c' && !it.keep && /\n/.test(it.s));
    const indent = line.items[0]?.t === 'ws' ? line.items[0].s : '';
    if (left && right) {
      if (removedHasNewline) {
        line.text = kept ? ` ${kept}\n` : '\n';
        return;
      }
      const lead = line.items[0]?.t === 'ws' ? ' ' : '';
      if (kept) line.text = `${lead}${kept} `;
      else line.text = OPENERS.has(prev) || CLOSERS.has(next) || next === ',' || next === ';' ? '' : ' ';
    } else if (left) {
      line.text = kept ? ` ${kept}` : '';
    } else if (right) {
      line.text = kept ? `${indent}${kept} ` : indent;
    } else if (kept) {
      line.text = `${indent}${kept}`;
    } else {
      line.drop = true;
      dropped = true;
    }
  });
  let keep = lines.filter((l) => !l.drop);
  if (dropped) {
    const isMiddle = (l) => {
      const i = lines.indexOf(l);
      return !(i === 0 && !bof) && !(i === last && !eof) && !(i === last && eof && l.nl === '');
    };
    const blank = (l) => isMiddle(l) && l.text === undefined && l.items.every((it) => it.t === 'ws');
    const tidy = [];
    for (const l of keep) {
      if (blank(l) && tidy.length > 0 && blank(tidy[tidy.length - 1])) continue;
      tidy.push(l);
    }
    keep = tidy;
    if (bof || OPENERS.has(prev)) {
      const first = keep.findIndex((l) => isMiddle(l));
      if (first >= 0) while (keep[first] && blank(keep[first])) keep.splice(first, 1);
    }
    if (eof || CLOSERS.has(next)) {
      for (let i = keep.length - 1; i >= 0; i -= 1) {
        if (!isMiddle(keep[i])) continue;
        if (blank(keep[i])) keep.splice(i, 1);
        else break;
      }
    }
  }
  return keep.map((l) => (l.text ?? l.items.map((it) => it.s).join('')) + l.nl).join('');
}

export function strip(text, file) {
  const { sf, found } = comments(text, file);
  const byPos = new Map(found.map((c) => [c.pos, c]));
  const kept = [];
  const removed = [];
  let out = '';
  let cursor = 0;
  const shebang = ts.getShebang(text);
  const start0 = shebang ? shebang.length : 0;
  for (const leaf of leaves(sf)) {
    const pos = Math.max(leaf.pos, leaf.pos === 0 ? start0 : 0);
    const end = leaf.getStart(sf);
    const ranges = triviaComments(text, leaf.pos).filter((r) => r.pos >= pos).map((r) => {
      const c = byPos.get(r.pos);
      const reason = keepReason(c.text);
      (reason ? kept : removed).push({ ...c, reason });
      return { pos: r.pos - pos, end: r.end - pos, keep: reason !== null };
    });
    if (ranges.length === 0) continue;
    out += text.slice(cursor, pos);
    out += rewriteTrivia(text.slice(pos, end), ranges, { bof: pos === 0, eof: leaf.kind === ts.SyntaxKind.EndOfFileToken, prev: text[pos - 1], next: text[end] });
    cursor = end;
  }
  out += text.slice(cursor);
  if (text.endsWith('\n') && !out.endsWith('\n') && out.length > 0) out += '\n';
  if (/^\s*$/.test(out)) out = '';
  return { text: out, kept, removed };
}

const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });

export function shape(text, file) {
  const sf = parse(text, file);
  const tokens = leaves(sf).map((l) => `${l.kind}:${text.slice(l.getStart(sf), l.end)}`);
  return { printed: printer.printFile(sf), tokens };
}

export function sameShape(before, after, file) {
  const a = shape(before, file);
  const b = shape(after, file);
  if (a.printed !== b.printed) return 'the printed syntax tree differs';
  if (a.tokens.length !== b.tokens.length) return `the token count differs (${a.tokens.length} before, ${b.tokens.length} after)`;
  const i = a.tokens.findIndex((t, n) => t !== b.tokens[n]);
  if (i >= 0) return `token ${i} differs: ${a.tokens[i]} became ${b.tokens[i]}`;
  return null;
}

export function lineBreaksBetweenTokens(text, file) {
  const sf = parse(text, file);
  return leaves(sf).slice(1, -1).map((l) => /\n/.test(text.slice(l.pos, l.getStart(sf))));
}

export function stripChecked(text, file) {
  const result = strip(text, file);
  const problem = sameShape(text, result.text, file);
  if (problem) throw new Error(`${file}: ${problem}`);
  const breaksBefore = lineBreaksBetweenTokens(text, file);
  const breaksAfter = lineBreaksBetweenTokens(result.text, file);
  const moved = breaksBefore.findIndex((b, i) => b !== breaksAfter[i]);
  if (moved >= 0) throw new Error(`${file}: the line break before token ${moved} changed, which can change automatic semicolon insertion`);
  const left = comments(result.text, file).found.map((c) => c.text);
  const expected = result.kept.map((c) => c.text);
  if (left.join('\0') !== expected.join('\0')) throw new Error(`${file}: the comments left are not the kept ones`);
  return result;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  const files = args.filter((a) => !a.startsWith('--'));
  const totals = { files: 0, changed: 0, bytesBefore: 0, bytesAfter: 0, removed: 0, kept: 0, keptReasons: {} };
  const per = [];
  for (const file of files) {
    const before = readFileSync(file, 'utf8');
    const r = stripChecked(before, file);
    totals.files += 1;
    totals.bytesBefore += Buffer.byteLength(before);
    totals.bytesAfter += Buffer.byteLength(r.text);
    totals.removed += r.removed.length;
    totals.kept += r.kept.length;
    for (const k of r.kept) totals.keptReasons[k.reason] = (totals.keptReasons[k.reason] ?? 0) + 1;
    if (r.text !== before) {
      totals.changed += 1;
      per.push({ file, bytesBefore: Buffer.byteLength(before), bytesAfter: Buffer.byteLength(r.text), linesBefore: before.split('\n').length, linesAfter: r.text.split('\n').length, removed: r.removed.length });
      if (!check) writeFileSync(file, r.text);
    }
  }
  console.log(JSON.stringify({ totals, files: per }, null, 2));
}

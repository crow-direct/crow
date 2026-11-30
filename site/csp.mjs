import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

export const cspHash = (text) => `sha256-${createHash('sha256').update(text.replace(/\r\n?/g, '\n'), 'utf8').digest('base64')}`;

const SPACE = /[\t\n\f\r ]/;
const LETTER = /[A-Za-z]/;
const RAWTEXT = new Set(['style', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'script']);
const RCDATA = new Set(['title', 'textarea']);
const FOREIGN = new Set(['svg', 'math']);
const INTEGRATION = new Set(['foreignobject', 'desc', 'title', 'annotation-xml', 'mi', 'mo', 'mn', 'ms', 'mtext']);

function readTag(html, i) {
  let j = i;
  while (j < html.length && !SPACE.test(html[j]) && html[j] !== '/' && html[j] !== '>') j++;
  const name = html.slice(i, j).toLowerCase();
  const attrs = new Map();
  let selfClosing = false;
  for (;;) {
    while (j < html.length && (SPACE.test(html[j]) || html[j] === '/')) selfClosing = html[j++] === '/';
    if (j >= html.length) throw new Error(`the <${name}> tag never ends`);
    if (html[j] === '>') return { name, attrs, selfClosing, end: j + 1 };
    selfClosing = false;
    const a = j;
    j++;
    while (j < html.length && !SPACE.test(html[j]) && !'/>='.includes(html[j])) j++;
    const attr = html.slice(a, j).toLowerCase();
    while (j < html.length && SPACE.test(html[j])) j++;
    let value = '';
    if (html[j] === '=') {
      j++;
      while (j < html.length && SPACE.test(html[j])) j++;
      if (html[j] === '"' || html[j] === "'") {
        const close = html.indexOf(html[j], j + 1);
        if (close < 0) throw new Error(`an attribute of <${name}> is never closed`);
        value = html.slice(j + 1, close);
        j = close + 1;
      } else {
        const v = j;
        while (j < html.length && !SPACE.test(html[j]) && html[j] !== '>') j++;
        value = html.slice(v, j);
      }
    }
    if (!attrs.has(attr)) attrs.set(attr, value);
  }
}

function endTagAt(html, name, from) {
  const lower = html.toLowerCase();
  for (let k = lower.indexOf(`</${name}`, from); k >= 0; k = lower.indexOf(`</${name}`, k + 1)) {
    const after = html[k + 2 + name.length];
    if (after === undefined || SPACE.test(after) || after === '/' || after === '>') return k;
  }
  return -1;
}

export function elements(html) {
  if (html.includes('\u0000')) throw new Error('a page holds a NUL character, which a browser replaces before hashing');
  const scripts = [], styles = [];
  let foreign = 0;
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;
    const next = html[lt + 1] ?? '';
    if (html.startsWith('<!--', lt)) {
      if (html[lt + 4] === '>') i = lt + 5;
      else if (html.startsWith('->', lt + 4)) i = lt + 6;
      else {
        const ends = [html.indexOf('-->', lt + 4), html.indexOf('--!>', lt + 4)].filter((k) => k >= 0);
        if (ends.length === 0) throw new Error('a comment never ends');
        const close = Math.min(...ends);
        i = close + (html.startsWith('-->', close) ? 3 : 4);
      }
    } else if (html.startsWith('<![CDATA[', lt) && foreign > 0) {
      throw new Error('a page holds <![CDATA[ inside <svg> or <math>, which this reader does not model');
    } else if (next === '!' || next === '?') {
      const close = html.indexOf('>', lt);
      i = close < 0 ? html.length : close + 1;
    } else if (next === '/' && LETTER.test(html[lt + 2] ?? '')) {
      const tag = readTag(html, lt + 2);
      if (FOREIGN.has(tag.name) && foreign > 0) foreign--;
      i = tag.end;
    } else if (next === '/') {
      const close = html.indexOf('>', lt);
      i = close < 0 ? html.length : close + 1;
    } else if (LETTER.test(next)) {
      const tag = readTag(html, lt + 1);
      i = tag.end;
      if (tag.name === 'plaintext') throw new Error('a page holds <plaintext>, which this reader does not model');
      if (tag.attrs.has('srcdoc')) throw new Error(`a <${tag.name}> carries srcdoc, a page inside an attribute that this reader does not read`);
      if (foreign > 0 && INTEGRATION.has(tag.name)) throw new Error(`a <${tag.name}> inside <svg> or <math> returns to HTML parsing, which this reader does not model`);
      if (FOREIGN.has(tag.name) && !tag.selfClosing) foreign++;
      if (!RAWTEXT.has(tag.name) && !RCDATA.has(tag.name)) continue;
      if (foreign > 0) {
        if (tag.name === 'script' || tag.name === 'style') throw new Error(`a <${tag.name}> sits inside <svg> or <math>, which this reader does not model`);
        continue;
      }
      const close = endTagAt(html, tag.name, i);
      if (close < 0) throw new Error(`a <${tag.name}> never ends`);
      const text = html.slice(i, close);
      if (tag.name === 'script' || tag.name === 'style') {
        if (/<!--|<\/?script|<\/?style/i.test(text)) throw new Error(`an inline <${tag.name}> holds "<!--", "<script" or "</script" ("<style", "</style"), which puts a browser in states this reader does not model: build the string from parts`);
        if (tag.name === 'script') scripts.push({ attrs: tag.attrs, text });
        else styles.push(text);
      }
      i = readTag(html, close + 2).end;
    } else i = lt + 1;
  }
  return { scripts, styles };
}

export function inlineBlocks(html) {
  const { scripts, styles } = elements(html);
  return { scripts: scripts.filter((s) => !s.attrs.has('src')).map((s) => s.text), styles };
}

export function scriptCountProblem(html) {
  const found = elements(html).scripts.length;
  const openers = (html.match(/<script(?=[\t\n\f\r />])/gi) ?? []).length;
  const closers = (html.match(/<\/script(?=[\t\n\f\r />])/gi) ?? []).length;
  if (found !== openers) return `the page has ${openers} "<script" openers but ${found} script elements as a browser reads it`;
  if (found !== closers) return `the page has ${closers} "</script" end tags but ${found} script elements as a browser reads it`;
  return null;
}

export function htmlFiles(dir) {
  const walk = (d) => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));
  return walk(dir).filter((p) => p.endsWith('.html')).map((p) => relative(dir, p).split(sep).join('/')).sort();
}

export function inlineHashesOf(dir) {
  const scripts = new Set(), styles = new Set();
  for (const f of htmlFiles(dir)) {
    const html = readFileSync(join(dir, f), 'utf8');
    const problem = scriptCountProblem(html);
    if (problem) throw new Error(`${f}: ${problem}`);
    let b;
    try {
      b = inlineBlocks(html);
    } catch (e) {
      throw new Error(`${f}: ${e.message}`);
    }
    for (const s of b.scripts) scripts.add(cspHash(s));
    for (const s of b.styles) styles.add(cspHash(s));
  }
  return { scripts: [...scripts].sort(), styles: [...styles].sort() };
}

export function writeInlineHashes(dir) {
  const hashes = inlineHashesOf(dir);
  writeFileSync(join(dir, 'csp-hashes.json'), `${JSON.stringify(hashes, null, 2)}\n`);
  return hashes;
}

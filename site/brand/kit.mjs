import { readFileSync } from 'node:fs';

const read = (f) => readFileSync(new URL(f, import.meta.url), 'utf8');

export const TOKENS_CSS = read('./tokens.css');
export const COMPONENTS_CSS = read('./components.css');
export const TOKENS = Object.fromEntries([...TOKENS_CSS.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));

const SECTIONS = Object.fromEntries(COMPONENTS_CSS.split(/^(?=\/\* part: )/m).map((s) => [/^\/\* part: ([a-z]+) \*\//.exec(s)?.[1] ?? '', s]));
export const PARTS = Object.keys(SECTIONS).filter((p) => p !== 'base');

const NEEDS = { dialog: ['iconbutton', 'field', 'button'] };
export function kitCss({ parts: asked = PARTS, scope = ':root', mark } = {}) {
  const parts = [...asked, ...asked.flatMap((p) => NEEDS[p] ?? [])];
  for (const p of parts) if (!SECTIONS[p]) throw new Error(`the kit has no part "${p}": it has ${PARTS.join(', ')}`);
  let css = TOKENS_CSS.replace(/^:root \{/m, `${scope} {`) + SECTIONS.base.replaceAll(':root {', `${scope} {`) + PARTS.filter((p) => parts.includes(p)).map((p) => SECTIONS[p]).join('');
  if (mark) css = css.replaceAll('url(/crow-mark.svg)', `url("${mark}")`).replaceAll('url(/crow-word.svg)', `url("${wordDataUri()}")`);
  return css;
}

const dataUri = (file) => `data:image/svg+xml,${encodeURIComponent(read(file))}`;
export const markDataUri = () => dataUri('../crow-mark.svg');
export const wordDataUri = () => dataUri('../crow-word.svg');

export const ICON_FILES = Object.freeze(['favicon.svg', 'favicon.ico', 'favicon-16.png', 'favicon-32.png', 'apple-touch-icon.png', 'icon-192.png', 'icon-512.png', 'site.webmanifest']);
export const iconBytes = (name) => {
  if (!ICON_FILES.includes(name)) throw new Error(`the kit has no icon file "${name}"`);
  return readFileSync(new URL(`./icons/${name}`, import.meta.url));
};
export function iconTags(html) {
  const end = html.search(/<\/head>/i);
  const head = end < 0 ? html : html.slice(0, end);
  const rel = (tag) => (/\srel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag) ?? []).slice(1).find((v) => v !== undefined) ?? '';
  return [...head.matchAll(/<link\b[^>]*>/gi)].map((m) => m[0]).filter((tag) => rel(tag).toLowerCase().split(/\s+/).some((t) => ['icon', 'apple-touch-icon', 'mask-icon', 'manifest'].includes(t)));
}
export const iconLinks = ({ base = '/' } = {}) => [
  `<link rel="icon" href="${esc(base)}favicon.ico" sizes="32x32">`,
  `<link rel="icon" type="image/svg+xml" href="${esc(base)}favicon.svg">`,
  `<link rel="icon" type="image/png" sizes="32x32" href="${esc(base)}favicon-32.png">`,
  `<link rel="icon" type="image/png" sizes="16x16" href="${esc(base)}favicon-16.png">`,
  `<link rel="apple-touch-icon" href="${esc(base)}apple-touch-icon.png">`,
  `<link rel="manifest" href="${esc(base)}site.webmanifest">`,
].join('\n');

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const ICON_PATHS = { chevron: '<path d="M9 5l7 7-7 7"/>', close: '<path d="M3 3l8 8M11 3l-8 8"/>', robot: '<path d="M8.2 4.5H4.6v15h3.6M15.8 4.5h3.6v15h-3.6"/><path d="M12 9.3v.01M12 14.7v.01" stroke-width="2.9"/>', mail: '<rect x="3" y="5.5" width="18" height="13" rx="2"/><path d="M3.5 7l8.5 6 8.5-6"/>' };
const ICON_BOX = { chevron: '0 0 24 24', close: '0 0 14 14', robot: '0 0 24 24', mail: '0 0 24 24' };
export const icon = (name) => `<svg class="ck-icon" viewBox="${ICON_BOX[name]}" aria-hidden="true">${ICON_PATHS[name]}</svg>`;

const brand = (home, name) => `<a class="ck-brand" href="${esc(home)}"><span class="ck-mark" aria-hidden="true"></span>${name === 'Crow' ? '<span class="ck-word">Crow</span>' : esc(name)}</a>`;

export const headerBar = ({ home, name = 'Crow', links = [], button, middleHtml = '' }) => `<header class="ck-bar"><div class="ck-bar-in">
${brand(home, name)}${middleHtml ? `\n${middleHtml}` : ''}
<span class="ck-gap"></span>
${links.map(([href, label, sign]) => sign ? `<a class="ck-nav ck-fold" href="${esc(href)}">${icon(sign)}<span class="ck-fold-text">${esc(label)}</span></a>` : `<a class="ck-nav" href="${esc(href)}">${esc(label)}</a>`).join('\n')}${button ? `\n${buttonHtml({ ...button, size: 'compact' })}` : ''}
</div></header>`;

export const footer = ({ home, name = 'Crow', tagline, pill, legal, links = [], extraHtml = '', afterHtml = '' }) => `<footer class="ck-foot">
<div class="ck-foot-row">${brand(home, name)}
<nav class="ck-foot-nav" aria-label="Footer">${links.map((l) => `<a href="${esc(l.href)}"${l.current ? ' aria-current="page"' : ''}${l.attrs ? ` ${l.attrs}` : ''}>${esc(l.label)}</a>`).join('')}${extraHtml}</nav></div>
<div class="ck-foot-bar"><span>${esc(legal)} · ${esc(tagline)}</span>${pill ? pillHtml({ label: pill }) : ''}</div>${afterHtml ? `\n${afterHtml}` : ''}
</footer>`;

function buttonHtml({ label, href, type = 'button', variant = 'filled', size = 'tall', attrs = '', sign }) {
  const cls = `ck-btn${variant === 'outlined' ? ' ck-btn-out' : ''}${size === 'compact' ? ' ck-btn-s' : ''}${sign ? ' ck-fold' : ''}`;
  const extra = attrs ? ` ${attrs}` : '';
  const inner = sign ? `${icon(sign)}<span class="ck-fold-text">${esc(label)}</span>` : esc(label);
  return href ? `<a class="${cls}" href="${esc(href)}"${extra}>${inner}</a>` : `<button class="${cls}" type="${esc(type)}"${extra}>${inner}</button>`;
}
export const button = buttonHtml;

function pillHtml({ label, tone = 'neutral' }) {
  return `<span class="ck-pill${tone === 'paid' ? ' ck-pill-paid' : tone === 'warn' ? ' ck-pill-warn' : ''}">${esc(label)}</span>`;
}
export const pill = pillHtml;

export const sectionHead = ({ eyebrow, title, lede, level = 1 }) => `<div class="ck-head">${eyebrow ? `<p class="ck-eyebrow">${esc(eyebrow)}</p>` : ''}<h${level} class="ck-title">${esc(title)}</h${level}>${lede ? `<p class="ck-lede">${esc(lede)}</p>` : ''}</div>`;

export const facts = (items) => `<div class="ck-facts">${items.map(({ value, label }) => `<div class="ck-fact"><span class="ck-fact-value">${esc(value)}</span><span class="ck-fact-label">${esc(label)}</span></div>`).join('')}</div>`;

export const table = ({ head, rows, label }) => `<table class="ck-table"${label ? ` aria-label="${esc(label)}"` : ''}><thead><tr>${head.map((h) => `<th scope="col">${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;

export const listRows = (items) => `<ul class="ck-rows">
${items.map(({ title, href, line, end }) => `<li class="ck-row">${href ? `<a class="ck-row-title" href="${esc(href)}">${esc(title)}</a>` : `<span class="ck-row-title">${esc(title)}</span>`}${line ? `<span class="ck-row-line">${esc(line)}</span>` : ''}${end ? `<span class="ck-row-end">${esc(end)}</span>` : ''}</li>`).join('\n')}
</ul>`;

export const card = ({ title, line, href }) => `<a class="ck-card" href="${esc(href)}"><span class="ck-card-title">${esc(title)}</span><span class="ck-card-line">${esc(line)}</span>${icon('chevron')}</a>`;

export const notice = ({ title, text, tone = 'neutral' }) => `<div class="ck-notice${tone === 'warn' ? ' ck-notice-warn' : ''}" role="${tone === 'warn' ? 'alert' : 'note'}"><p class="ck-notice-title">${esc(title)}</p><p class="ck-notice-text">${esc(text)}</p></div>`;

export const disclosure = ({ summary, bodyHtml }) => `<details class="ck-disc"><summary>${esc(summary)}</summary><div class="ck-disc-body">${bodyHtml}</div></details>`;

export const dialog = ({ id, titleId, title, formHtml }) => `<dialog class="ck-dialog" id="${esc(id)}" aria-labelledby="${esc(titleId)}"><form class="ck-dialog-form" novalidate><div class="ck-dialog-head"><h2 class="ck-dialog-title" id="${esc(titleId)}">${esc(title)}</h2><button class="ck-icon-btn ck-dialog-close" type="button" aria-label="Close">${icon('close')}</button></div>${formHtml}</form></dialog>`;

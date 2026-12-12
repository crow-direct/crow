import { readFileSync } from 'node:fs';
import { kitCss, pill } from '../../../site/brand/kit.mjs';

const drawing = (file: string, cls: string): string =>
  readFileSync(new URL(`../../../site/${file}`, import.meta.url), 'utf8').trim().replace('<svg ', `<svg class="${cls}" aria-hidden="true" `).replace('<title>Crow</title>', '').replace(/fill="#[0-9a-f]+"/, 'fill="currentColor"');

export const HEADER = `<header class="ck-bar"><div class="ck-bar-in"><span class="ck-brand" role="img" aria-label="Crow">${drawing('crow-mark.svg', 'mark')}${drawing('crow-word.svg', 'word')}</span><span class="ck-gap"></span>${pill({ label: 'Test network only' })}</div></header>`;

export const STYLE = `${kitCss({ parts: ['bar', 'button', 'field', 'pill', 'head', 'fact', 'notice', 'disclosure'] })}
:root{--bar:var(--ink)}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;text-size-adjust:100%;-webkit-tap-highlight-color:transparent}
body{margin:0;background:var(--page);color:var(--ink);font:var(--size-body)/var(--lead-body) var(--font);letter-spacing:var(--track-body);overflow-wrap:anywhere;word-break:break-word;-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale}
.mark{width:30px;height:30px}.word{width:51.6px;height:18px}
main{max-width:calc(600px + 2 * var(--gutter));margin:0 auto;padding:var(--space-5) var(--gutter) var(--space-7)}
section{min-width:0;margin-bottom:var(--space-4);padding:var(--space-5);border:var(--hairline) solid var(--hair);border-radius:var(--radius-card);corner-shape:squircle;background:var(--card)}section.off{display:none}
@media (max-width:600px){section{padding:var(--space-5) var(--space-4)}}
h1,h2{margin:0;font-weight:var(--weight-strong);text-wrap:balance}
section h1{margin:var(--space-2) 0 var(--space-4);font-size:var(--size-title);line-height:var(--lead-title);letter-spacing:var(--track-title)}
h2{margin-bottom:var(--space-3);font-size:var(--size-lede);line-height:var(--lead-lede);letter-spacing:var(--track-lede)}
p{margin:0 0 var(--space-4);color:var(--ink-2)}
ul,ol{margin:0;padding-left:20px}li{margin:var(--space-1) 0}
a{color:var(--ink);text-decoration-thickness:var(--hairline);text-underline-offset:4px}a:active{opacity:.6}a:focus-visible{outline:2px solid var(--ink);outline-offset:2px}
@media (hover:hover) and (pointer:fine){a:hover{color:var(--ink-2)}}
section>.ck-btn,#out>.ck-btn{width:100%;margin-top:var(--space-3);padding-block:var(--space-3);white-space:normal}
.note{margin:var(--space-2) 0 0;font-size:var(--size-small);line-height:var(--lead-small);letter-spacing:var(--track-small);color:var(--ink-2)}
.mid{text-align:center;text-wrap:balance}
.ck-notice,.ck-error,#out>*+*{margin-top:var(--space-3)}.ck-notice{line-height:var(--lead-small)}.ck-notice ul{margin-top:var(--space-1);font-size:var(--size-small)}
`;

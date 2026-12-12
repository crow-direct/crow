import { mkdirSync, writeFileSync } from 'node:fs';
import { HOME_PAGE } from '../src/home-page.ts';
import { REQUEST_PAGE } from '../src/request-page.ts';

const out = new URL('../dist/pages/', import.meta.url);
mkdirSync(out, { recursive: true });
for (const [file, page] of [['home.html', HOME_PAGE], ['request.html', REQUEST_PAGE]] as const) writeFileSync(new URL(file, out), page);
console.log('Wrote the approval pages to apps/test-ramp/dist/pages.');

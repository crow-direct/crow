import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
// @ts-expect-error -- plain ESM module without type declarations
import { FACES, SHEETS, addFonts, fontsDir } from '../site/fonts.mjs';
// @ts-expect-error -- plain ESM module without type declarations
import { secured } from '../apps/site/headers.js';

const folder = () => mkdtempSync(join(tmpdir(), 'crow-fonts-'));
const built = () => {
  const out = folder();
  for (const sheet of SHEETS as string[]) writeFileSync(join(out, sheet), 'body { margin: 0; }');
  return out;
};

describe('the site’s font files (T-729)', () => {
  it('copies each file and declares it in every stylesheet', () => {
    const out = built(), dir = folder();
    for (const [file] of FACES as [string, number][]) writeFileSync(join(dir, file), `bytes of ${file}`);
    expect(addFonts(out, dir)).toMatch(/^ABC Areal is in this build/);
    for (const [file, weight] of FACES as [string, number][]) {
      expect(readFileSync(join(out, 'fonts', file), 'utf8')).toBe(`bytes of ${file}`);
      for (const sheet of SHEETS as string[]) expect(readFileSync(join(out, sheet), 'utf8')).toContain(`url("/fonts/${file}") format("woff2"); font-weight: ${weight};`);
    }
  });

  it('builds without the files, says so, and points no page at a missing file', () => {
    const out = built();
    expect(addFonts(out, folder())).toMatch(/^ABC Areal is NOT in this build.*ABCAreal-Regular\.woff2 and no ABCAreal-Medium\.woff2/);
    expect(existsSync(join(out, 'fonts'))).toBe(false);
    for (const sheet of SHEETS as string[]) expect(readFileSync(join(out, sheet), 'utf8')).toBe('body { margin: 0; }');
  });

  it('reads the folder CROW_FONTS_DIR names, or the private repository in the main checkout', () => {
    expect(fontsDir({ CROW_FONTS_DIR: '/fonts-here' })).toBe('/fonts-here');
    expect(fontsDir({})).toMatch(/\/reports\/crow-private\/brand\/fonts\/areal$/);
  });

  it('keeps a font for this site’s own pages and lets a browser cache it, but not a missing one', () => {
    const answer = (status: number, type: string) => secured(new Response('x', { status, headers: { 'content-type': type } }), { hashes: null }).headers;
    expect(answer(200, 'font/woff2').get('cross-origin-resource-policy')).toBe('same-origin');
    expect(answer(200, 'font/woff2').get('cache-control')).toBe('public, max-age=604800');
    expect(answer(404, 'font/woff2').get('cache-control')).toBeNull();
    expect(answer(200, 'text/css').get('cross-origin-resource-policy')).toBe('cross-origin');
  });

  it('has no font file in this public repository: the licence forbids it', () => {
    const tracked = execFileSync('git', ['ls-files', '*.woff', '*.woff2', '*.ttf', '*.otf'], { encoding: 'utf8' });
    expect(tracked).toBe('');
  });
});

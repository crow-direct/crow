import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const SPEC = /^\s*(?:import|export)\b[^;'"]*?\bfrom\s*['"]([^'"]+)['"]|^\s*import\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/gm;

describe('the procurement runner on the always-on server', () => {
  it('imports no package by name: tools/procure has no package.json, so the server resolves only node: modules and relative files', () => {
    const bare: string[] = [];
    for (const f of readdirSync(here).filter((n) => n.endsWith('.ts') && !n.endsWith('.test.ts'))) {
      for (const m of readFileSync(join(here, f), 'utf8').matchAll(SPEC)) {
        const spec = (m[1] ?? m[2] ?? m[3])!;
        if (!spec.startsWith('.') && !spec.startsWith('node:')) bare.push(`${f}: ${spec}`);
      }
    }
    expect(bare).toEqual([]);
  });
});

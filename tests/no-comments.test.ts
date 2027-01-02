import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { inScope, keepReason, scan, scriptComments, solFlagged } from '../scripts/comment-guard.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

describe('no comments in code (N263)', () => {
  it('finds no comment outside the allowed kinds in the tracked code files', () => {
    const { files, problems } = scan(root);
    expect(files).toBeGreaterThan(500);
    expect(problems, `Remove these comments or move the reason into the code, a test or a doc:\n${problems.join('\n')}`).toEqual([]);
  });

  it('flags explanations and keeps directives, shebangs and licence headers', () => {
    const src = '#!/usr/bin/env node\n// SPDX-License-Identifier: Apache-2.0\n// explain\nconst a = "// text"; /* why */\n// eslint-disable-next-line no-console\nconsole.log(`/* t */`, /\\/\\/x/);\n/** doc */\nexport const b = 1; // @ts-expect-error ok\n';
    const texts = scriptComments(src, 'a.ts').map((c) => c.text);
    expect(texts).toContain('// explain');
    expect(texts).toContain('/* why */');
    expect(texts).toContain('/** doc */');
    expect(texts.some((t) => t.includes('text') || t.includes('/* t */'))).toBe(false);
  });

  it('names the reason for each kept comment and none for an explanation', () => {
    expect(keepReason('// eslint-disable-line')).toBe('eslint directive');
    expect(keepReason('// the reason this works')).toBeNull();
  });

  it.each([
    ['const u = "http://x"; // a', ['// a']],
    ["const r = /[/*]\\/\\//; /* b */ const d = 4 / 2; // c", ['/* b */', '// c']],
    ['const t = `//${ /* d */ `/*${1 /* e */}*/` }//`;', ['/* d */', '/* e */']],
    ['// it says "/* f"\nconst s = "*/";', ['// it says "/* f"']],
    ['/* "g" // */ const q = \'// no\'; /** h */', ['/* "g" // */', '/** h */']],
    ['const k = 1; // the last line', ['// the last line']],
  ])('tells comments from strings, patterns and templates: %s', (src, want) => {
    expect(scriptComments(src, 'a.ts').map((c) => c.text)).toEqual(want);
  });

  it('reads JSX text as text, not as a comment', () => {
    expect(scriptComments('export const A = () => <a>http://x</a>; // note\n', 'a.tsx').map((c) => c.text)).toEqual(['// note']);
  });

  it('allows NatSpec only in a contract interface file and SPDX everywhere', () => {
    const sol = '// SPDX-License-Identifier: MIT\n/// @notice x\ncontract C { string s = "// no"; // why\n}\n';
    expect(solFlagged(sol, 'contracts/src/IThing.sol').map((c) => c.text)).toEqual(['// why']);
    expect(solFlagged(sol, 'contracts/src/Thing.sol').map((c) => c.text)).toEqual(['/// @notice x', '// why']);
  });

  it('leaves generated, vendored and out-of-scope files alone', () => {
    for (const f of ['site/try.mjs', 'site/buy.mjs', 'packages/core/src/validators.generated.ts', 'contracts/lib/x/A.sol', 'contracts/scripts/mutate.mjs', 'fixtures/x.mjs', 'contracts/test/differential/old/A.sol', 'a/node_modules/b.js']) expect(inScope(f)).toBe(false);
    for (const f of ['examples/verify.ts', 'site/build.mjs', 'contracts/src/HoldbackRules.sol']) expect(inScope(f)).toBe(true);
  });
});

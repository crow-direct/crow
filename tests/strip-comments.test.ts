import { describe, expect, it } from 'vitest';
import { keepReason, sameShape, strip, stripChecked } from '../scripts/strip-comments.mjs';
import { stripShell, stripToml, stripYaml } from '../scripts/strip-hash-comments.mjs';

const run = (text: string, file = 'a.ts') => stripChecked(text, file).text;

describe('strip-comments (T-636)', () => {
  it('removes own-line, trailing and block comments with the lines they leave', () => {
    const src = '// header\n// more\n\nimport x from "x";\n\n/** doc */\nexport function f(a: number) {\n  // inside\n  return a + 1; // trailing\n}\n';
    expect(run(src)).toBe('import x from "x";\n\nexport function f(a: number) {\n  return a + 1;\n}\n');
  });

  it('never touches comment-like text in strings, templates and regular expressions', () => {
    const src = "const a = '// not a comment';\nconst b = `/* still text ${1 /* gone */} // text`;\nconst c = /\\/\\/ x/g;\nconst d = \"/* x */\";\n";
    expect(run(src)).toBe("const a = '// not a comment';\nconst b = `/* still text ${1} // text`;\nconst c = /\\/\\/ x/g;\nconst d = \"/* x */\";\n");
  });

  it('keeps blank lines inside template literals next to removed comments', () => {
    const src = 'const t = `a\n\n\nb`;\n// c\n\n\nconst u = 1;\n';
    expect(run(src)).toBe('const t = `a\n\n\nb`;\n\nconst u = 1;\n');
  });

  it('keeps shebangs and the directives tools read', () => {
    const src = '#!/usr/bin/env node\n// @ts-nocheck\n/// <reference types="node" />\n// explain\n// eslint-disable-next-line no-console -- reason\nconsole.log(1); // @ts-expect-error ok\nconst p = /* @__PURE__ */ f();\n/*! licence */\n// SPDX-License-Identifier: MIT\n';
    const out = run(src, 'a.mjs');
    expect(out).toContain('#!/usr/bin/env node\n');
    for (const kept of ['// @ts-nocheck', '/// <reference types="node" />', '// eslint-disable-next-line no-console -- reason', '// @ts-expect-error ok', '/* @__PURE__ */', '/*! licence */', '// SPDX-License-Identifier: MIT']) expect(out).toContain(kept);
    expect(out).not.toContain('explain');
  });

  it('keeps a separator where removing an inline comment would join two tokens', () => {
    expect(run('const a = 1 - /* x */ -1;\n')).toBe('const a = 1 - -1;\n');
    expect(run('f(/* x */ a, b /* y */);\n')).toBe('f(a, b);\n');
  });

  it('keeps the line break a multi-line comment stands for after return', () => {
    const src = 'function g() {\n  return /* a\n  b */ 1;\n}\n';
    const out = run(src);
    expect(sameShape(src, out, 'a.ts')).toBeNull();
    expect(out).not.toContain('/*');
  });

  it('empties a file of only comments', () => {
    expect(run('// only\n/* comments */\n')).toBe('');
  });

  it('strips JSONC and keeps its value', () => {
    const src = '{\n  // why\n  "a": 1, // note\n  "b": "// kept"\n}\n';
    expect(run(src, 'w.jsonc')).toBe('{\n  "a": 1,\n  "b": "// kept"\n}\n');
  });

  it('names the reason for each kept comment and none for an explanation', () => {
    expect(keepReason('// eslint-disable-line')).toBe('eslint directive');
    expect(keepReason('// the reason this works')).toBeNull();
  });

  it('reports what it kept and removed', () => {
    const r = strip('// a\n// @ts-ignore\nconst x = 1;\n', 'a.ts');
    expect(r.removed.map((c) => c.text)).toEqual(['// a']);
    expect(r.kept.map((c) => c.reason)).toEqual(['TypeScript directive']);
  });
});

describe('strip-hash-comments (T-636)', () => {
  it('drops full-line shell comments outside heredocs and keeps directives and named usage lines', () => {
    const src = '#!/bin/bash\n# usage: x\n# explain\n\n# shellcheck disable=SC2016\necho "# not a comment" # trailing stays\ncat <<EOF\n# heredoc text\nEOF\n';
    const r = stripShell(src, { keepLines: new Set([2]) });
    expect(r.text).toBe('#!/bin/bash\n# usage: x\n\n# shellcheck disable=SC2016\necho "# not a comment" # trailing stays\ncat <<EOF\n# heredoc text\nEOF\n');
  });

  it('keeps YAML comments that are part of a block scalar and drops the rest', () => {
    const src = '# top\na: 1\nrun: |\n  # shell comment, part of the string\n  echo hi\n# end\n';
    expect(stripYaml(src).text).toBe('a: 1\nrun: |\n  # shell comment, part of the string\n  echo hi\n');
  });

  it('refuses TOML with multi-line strings', () => {
    expect(() => stripToml('a = """\n# x\n"""\n')).toThrow();
    expect(stripToml('# why\na = 1\n').text).toBe('a = 1\n');
  });
});

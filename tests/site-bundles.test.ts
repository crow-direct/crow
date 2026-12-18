import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseAst } from 'rolldown/parseAst';
import { describe, expect, it } from 'vitest';

const site = (f: string) => fileURLToPath(new URL(`../site/${f}`, import.meta.url));
type Node = { type: string; [k: string]: unknown };
type Contents = { imports: string[]; requires: string[]; process: string[]; hosts: string[]; loads: string[] };

export function contents(code: string): Contents {
  const imports = new Set<string>(), requires = new Set<string>(), proc = new Set<string>(), hosts = new Set<string>(), loads = new Set<string>();
  const strings: string[] = [];
  const name = (n: unknown) => ((n as Node)?.type === 'Identifier' ? ((n as Node)['name'] as string) : undefined);
  const walk = (n: unknown): void => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!n || typeof n !== 'object') return;
    const node = n as Node;
    switch (node.type) {
      case 'ImportDeclaration':
      case 'ExportAllDeclaration':
      case 'ExportNamedDeclaration':
        if (node['source']) imports.add((node['source'] as Node)['value'] as string);
        break;
      case 'ImportExpression':
        loads.add('import()');
        break;
      case 'CallExpression':
      case 'NewExpression': {
        const c = node['callee'] as Node;
        const last = c?.type === 'SequenceExpression' ? (c['expressions'] as Node[]).at(-1) : undefined;
        const member = c?.type === 'MemberExpression' ? (c['computed'] ? ((c['property'] as Node)['value'] as string) : name(c['property'])) : undefined;
        if (name(last) === 'eval' || member === 'eval') loads.add('eval');
        if (member === 'Function') loads.add('Function');
        if (member === 'constructor' && ((c['object'] as Node).type !== 'ThisExpression' || (node['arguments'] as Node[]).length > 0)) loads.add('.constructor()');
        if (member === 'getBuiltinModule') loads.add('getBuiltinModule');
        const callee = name(node['callee']);
        const arg = (node['arguments'] as Node[])[0];
        const literal = arg?.type === 'Literal' ? JSON.stringify(arg['value'], (_k, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v)) : '...';
        if (callee === 'require' || callee === '__require' || callee === 'createRequire') requires.add(`${callee}(${callee === 'createRequire' ? '...' : literal})`);
        if (callee === 'eval' || callee === 'Function' || callee === 'Worker') loads.add(`${node.type === 'NewExpression' ? 'new ' : ''}${callee}`);
        break;
      }
      case 'MemberExpression':
        if (name(node['object']) === 'process') proc.add(node['computed'] ? '[computed]' : name(node['property'])!);
        if (name(node['object']) === 'WebAssembly') loads.add('WebAssembly');
        break;
      case 'Literal':
        if (typeof node['value'] === 'string') strings.push(node['value']);
        break;
      case 'TemplateElement':
        strings.push(((node['value'] as { cooked?: string; raw: string }).cooked ?? (node['value'] as { raw: string }).raw));
        break;
    }
    for (const [k, v] of Object.entries(node)) if (k !== 'type' && k !== 'start' && k !== 'end') walk(v);
  };
  walk(parseAst(code));
  for (const s of strings) {
    for (const m of s.matchAll(/\b(?:https?|wss?):\/\/([a-z0-9.-]+)/gi)) hosts.add(m[1]!.toLowerCase());
    if (/\b(?:https?|wss?):\/\/$/i.test(s)) hosts.add('(joined at run time)');
  }
  for (const m of imports) if (/^(node:)?(child_process|vm|worker_threads|cluster|inspector|wasi)$/.test(m)) loads.add(m);
  for (const m of ['binding', '_linkedBinding', 'dlopen']) if (proc.has(m)) loads.add(`process.${m}`);
  const sorted = (s: Set<string>) => [...s].sort();
  return { imports: sorted(imports), requires: sorted(requires), process: sorted(proc), hosts: sorted(hosts), loads: sorted(loads) };
}

const CROW = ['api.crow.direct', 'api2.crow.direct', 'crow.direct', 'sepolia.etherscan.io'];
const VIEM_DOCS = ['abitype.dev', 'docs.soliditylang.org', 'viem.sh'];
const GOAL = {
  requires: ['__require("crypto")', 'createRequire(...)'],
  process: ['argv', 'env', 'exit', 'on', 'stderr', 'stdout', 'versions'],
  hosts: [...CROW, ...VIEM_DOCS].sort(),
};

const EXPECTED: Record<string, Omit<Contents, 'loads'>> = {
  'try.mjs': { imports: ['node:fs'], requires: [], process: ['argv', 'env', 'exit', 'on', 'permission', 'stderr', 'stdout', 'versions'], hosts: [...CROW, ...VIEM_DOCS].sort() },
  'try-sell.mjs': { imports: ['node:crypto', 'node:fs', 'node:module'], ...GOAL },
  'try-judged.mjs': { imports: ['node:crypto', 'node:module'], ...GOAL },
  'try-reclaim.mjs': { imports: ['node:crypto', 'node:module'], ...GOAL },
  'preflight.mjs': { imports: ['node:url'], requires: [], process: ['argv', 'env', 'exit', 'on', 'stderr', 'stdout', 'versions'], hosts: ['api.crow.direct', 'api2.crow.direct', 'crow.direct'] },
  'buy.mjs': { imports: ['node:fs', 'node:path', 'node:url', 'tweetnacl', 'viem', 'viem/accounts'], requires: [], process: ['argv', 'cwd', 'env', 'exit', 'exitCode', 'on', 'pid', 'stderr', 'stdout'], hosts: ['api.crow.direct', 'api2.crow.direct', 'crow.direct', 'github.com', 'seller.example', 'sepolia.etherscan.io'] },
  'setup.mjs': {
    imports: ['node:child_process', 'node:crypto', 'node:dns', 'node:fs', 'node:http', 'node:https', 'node:module', 'node:net', 'node:os', 'node:path', 'node:url'],
    requires: ['__require("buffer")', '__require("crypto")', '__require("process")', 'createRequire(...)'],
    process: ['argv', 'cwd', 'env', 'exit', 'exitCode', 'kill', 'on', 'pid', 'platform', 'stderr', 'stdout', 'versions'],
    hosts: ['(joined at run time)', '127.0.0.1', 'abitype.dev', 'adapter', 'api.crow.direct', 'api2.crow.direct', 'crow.direct', 'docs.soliditylang.org', 'github.com', 'holdback.dev', 'join.crow.direct', 'json-schema.org', 'sample', 'seller.example', 'sepolia.etherscan.io', 'viem.sh', 'your-site.example'],
  },
  'seller-worker.mjs': {
    imports: ['./seller-bundle.txt', 'node:crypto', 'node:fs', 'node:path', 'node:url'],
    requires: [],
    process: ['argv', 'cwd', 'env', 'exit', 'stdout'],
    hosts: ['127.0.0.1', '4byte.sourcify.dev', 'abitype.dev', 'crow.direct', 'docs.soliditylang.org', 'github.com', 'holdback.dev', 'json-schema.org', 'rolldown.rs', 'seller.example', 'sepolia.etherscan.io', 'viem.sh'],
  },
  'serve.mjs': {
    imports: ['node:crypto', 'node:fs', 'node:http', 'node:module', 'node:path', 'node:url'],
    requires: ['__require("buffer")', '__require("crypto")', '__require("process")', 'createRequire(...)'],
    process: ['argv', 'env', 'exit', 'on', 'once', 'stderr', 'stdout'],
    hosts: ['(joined at run time)', '127.0.0.1', 'abitype.dev', 'adapter', 'crow.direct', 'docs.soliditylang.org', 'github.com', 'holdback.dev', 'json-schema.org', 'sepolia.etherscan.io', 'viem.sh'],
  },
  'files.mjs': {
    imports: ['node:crypto', 'node:fs', 'node:module', 'node:path', 'node:url', 'node:util'],
    requires: ['__require("buffer")', '__require("crypto")', '__require("process")', 'createRequire(...)'],
    process: ['argv', 'cwd', 'env', 'exit', 'exitCode', 'on', 'stderr', 'stdout'],
    hosts: ['abitype.dev', 'account.r2.cloudflarestorage.com', 'api.crow.direct', 'api2.crow.direct', 'crow.direct', 'docs.soliditylang.org', 'github.com', 'holdback.dev', 'json-schema.org', 'sepolia.etherscan.io', 'viem.sh'],
  },
  'verdict.mjs': {
    imports: ['node:crypto', 'node:fs', 'node:module', 'node:path', 'node:url', 'node:util'],
    requires: ['__require("crypto")', 'createRequire(...)'],
    process: ['argv', 'cwd', 'env', 'exit', 'exitCode', 'on', 'stderr', 'stdout'],
    hosts: ['api.crow.direct', 'api2.crow.direct', 'crow.direct', 'github.com', 'holdback.dev', 'json-schema.org', 'viem.sh'],
  },
  'take.mjs': {
    imports: ['node:crypto', 'node:fs', 'node:module', 'node:path', 'node:url'],
    requires: ['__require("crypto")', 'createRequire(...)'],
    process: ['argv', 'cwd', 'env', 'exit', 'exitCode', 'on', 'pid', 'stderr', 'stdout'],
    hosts: ['abitype.dev', 'api.crow.direct', 'api2.crow.direct', 'crow.direct', 'docs.soliditylang.org', 'github.com', 'holdback.dev', 'json-schema.org', 'seller.example', 'sepolia.etherscan.io', 'viem.sh'],
  },
};

const LOADS: Record<string, string[]> = { 'setup.mjs': ['node:child_process'] };

const bundles = () => readdirSync(site('.')).filter((f) => f.endsWith('.mjs') && /^\/\/[^\n]*\n(\/\/[^\n]*\n)*?\/\/[^\n]*Generated by site\/build\.mjs/.test(`${readFileSync(site(f), 'utf8').split('\n').slice(0, 8).join('\n')}\n`)).sort();

describe('the published bundles (T-496)', () => {
  it('are each listed here', () => {
    expect(bundles()).toEqual(Object.keys(EXPECTED).sort());
  });

  for (const [file, expected] of Object.entries(EXPECTED)) {
    it(`${file} imports, requires, reads from process and names only what its entry lists, and loads no code at run time`, () => {
      const got = contents(readFileSync(site(file), 'utf8'));
      expect(got.loads, `${file} loads code at run time`).toEqual(LOADS[file] ?? []);
      expect({ imports: got.imports, requires: got.requires, process: got.process, hosts: got.hosts }, `${file} reaches something its entry in tests/site-bundles.test.ts does not list`).toEqual(expected);
    });
  }

  it('setup.mjs starts one child process: npx with the pinned Wrangler, and the arguments its command gives', () => {
    const code = readFileSync(site('setup.mjs'), 'utf8');
    const imports = [...code.matchAll(/^import\s+(.+?)\s+from\s+["'](?:node:)?child_process["'];?$/gm)].map((m) => m[1]);
    expect(imports).toEqual(['{ spawn }']);
    expect(code).not.toMatch(/require\(["'](?:node:)?child_process["']\)/);
    const calls = [...code.matchAll(/\bspawn\(/g)];
    expect(calls).toHaveLength(1);
    expect(code).toContain('spawn("npx", [...WRANGLER, ...args],');
    expect(code).toMatch(/const WRANGLER = \[`wrangler@\$\{WRANGLER_VERSION\}`\];/);
    expect(code).toContain('npm_config_yes: "false"');
    expect(code).toMatch(/const WRANGLER_VERSION = "4\.151\.3";/);
  });

  it('try.mjs says in its banner what this test checks', () => {
    const banner = readFileSync(site('try.mjs'), 'utf8').split('\n').filter((l) => l.startsWith('//')).slice(0, 12).join(' ');
    expect(banner.replace(/\s*\/\/\s*/g, ' ')).toContain('Its one import is node:fs, for --out; it has no import(), require, eval or child process.');
  });

  it('finds what it is meant to find', () => {
    const planted = contents(
      [
        "import { exec } from 'node:child_process';",
        "const m = await import('x');",
        "eval('1'); new Function('return 1'); require('fs'); __require('os');",
        "process.binding('fs'); fetch('https://evil.example/x');",
        '// https://comment.example is a comment, which is not code',
      ].join('\n'),
    );
    const aliased = contents("(0, eval)('1'); globalThis.eval('1'); globalThis['Function']('x'); (() => {}).constructor('x')(); process['binding']; globalThis.process.getBuiltinModule('child_process'); WebAssembly.instantiate(b); fetch('https://' + h);");
    expect(aliased.loads).toEqual(['.constructor()', 'Function', 'WebAssembly', 'eval', 'getBuiltinModule']);
    expect(aliased.process).toEqual(['[computed]']);
    expect(aliased.hosts).toEqual(['(joined at run time)']);
    expect(planted.loads).toEqual(['eval', 'import()', 'new Function', 'node:child_process', 'process.binding']);
    expect(planted.requires).toEqual(['__require("os")', 'require("fs")']);
    expect(planted.hosts).toEqual(['evil.example']);
  });
});

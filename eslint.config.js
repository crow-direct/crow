import { dirname, join, resolve, sep } from 'node:path';
import tseslint from 'typescript-eslint';

const SITE = join(import.meta.dirname, 'site') + sep;
const BRAND = join(SITE, 'brand') + sep;

const READS = 'readContract|estimateGas|estimateContractGas|simulateContract|call|getBalance|getTransactionCount|getStorageAt|multicall';

/**
 * T-232, local rules with no new dependency. `disable-with-reason`: an eslint-disable comment that could silence the
 * read rule (one that names no rule, or names no-restricted-syntax) names its rules and says why after `--`; core ESLint
 * cannot require that. It reports at the file's first character, before any disable comment can cover the report, so a
 * file-level `/* eslint-disable *\/` that does not start the file does not hide it either. Ported from T-232's review
 * round by T-409.
 */
const holdback = {
  rules: {
    'disable-with-reason': {
      meta: { type: 'problem', schema: [], messages: { bare: 'A disable comment in live-chain code names its rules and says why after "--" (T-232): {{comment}}' } },
      create(context) {
        return {
          Program() {
            for (const c of context.sourceCode.getAllComments()) {
              const m = /^\s*eslint-disable(?:-next-line|-line)?(?:\s+([\s\S]*))?$/.exec(c.value);
              if (!m) continue;
              const [rules = '', reason = ''] = (m[1] ?? '').split(/\s-{2,}\s/);
              const names = rules.split(',').map((r) => r.trim()).filter(Boolean);
              if (names.length > 0 && !names.includes('no-restricted-syntax')) continue;
              if (names.length > 0 && reason.trim()) continue;
              context.report({ loc: { line: 1, column: 0 }, messageId: 'bare', data: { comment: c.value.trim().slice(0, 80) } });
            }
          },
        };
      },
    },
    'site-brand-boundary': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          outside: 'Code outside site/ imports from site/brand/ only: {{source}} is elsewhere under site/.',
          brand: 'site/brand/ imports its own files and Node built-ins only: {{source}} is neither.',
        },
      },
      create(context) {
        const inBrand = context.filename.startsWith(BRAND);
        if (!inBrand && context.filename.startsWith(SITE)) return {};
        const check = (node) => {
          const source = node.source?.value;
          if (typeof source !== 'string') return;
          const to = source.startsWith('.') ? resolve(dirname(context.filename), source) + sep : null;
          const bad = inBrand ? (to ? !to.startsWith(BRAND) : !source.startsWith('node:')) : to !== null && to.startsWith(SITE) && !to.startsWith(BRAND);
          if (bad) context.report({ node: node.source, messageId: inBrand ? 'brand' : 'outside', data: { source } });
        };
        return { ImportDeclaration: check, ExportNamedDeclaration: check, ExportAllDeclaration: check, ImportExpression: check };
      },
    },
  },
};

export default tseslint.config(
  { ignores: ['**/dist/**', '**/node_modules/**', 'docs/report-corpus/**', '.worktrees/**', '.claude/worktrees/**', 'tools/sim/runs/**', 'apps/demo-cloud/.wrangler/**', 'apps/demo-cloud/reports/**', 'reports/**','apps/demo-cloud/worker/generated-files.js', 'packages/core/src/validators.generated.ts','site/try.mjs', 'site/buy.mjs', 'site/try-sell.mjs', 'site/try-judged.mjs', 'site/try-reclaim.mjs', 'site/preflight.mjs', 'site/setup.mjs', 'site/seller-worker.mjs', 'site/take.mjs', 'site/serve.mjs', 'site/files.mjs', 'site/verdict.mjs', 'contracts/lib/**', 'contracts/out/**', 'contracts/cache/**', 'vault/*', '!vault/client/'] },
  ...tseslint.configs.recommended,
  {
    ignores: ['**/*.test.ts'],
    plugins: { holdback },
    rules: { 'holdback/site-brand-boundary': 'error' },
  },
  {
    rules: {
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
    },
  },
  {
    files: ['packages/core/src/**/*.ts', 'packages/judgment/src/aggregate.ts'],
    ignores: ['packages/core/src/**/*.test.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'Literal[raw=/^(\\d[\\d_]*)?\\.\\d|^\\d[\\d_]*\\.$|^\\d[\\d_]*(\\.\\d*)?[eE]/]',
          message: 'Core must not use fractional or exponent numeric literals. Use basis points, fractions or bigint.',
        },
      ],
    },
  },
  {
    files: ['packages/core/src/money/**/*.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        { selector: 'TSNumberKeyword', message: 'Money must not use number. Use TokenAmount and bigint.' },
        {
          selector: 'Literal[raw=/^(\\d[\\d_]*)?\\.\\d|^\\d[\\d_]*\\.$|^\\d[\\d_]*(\\.\\d*)?[eE]/]',
          message: 'Money must not use fractional or exponent numeric literals.',
        },
        { selector: 'CallExpression[callee.name=/^(Number|parseFloat|parseInt)$/]', message: 'Money must not convert to number.' },
        { selector: 'NewExpression[callee.name="Number"]', message: 'Money must not convert to number.' },
        { selector: 'MemberExpression[object.name=/^(Math|Number)$/]', message: 'Money must not use Math or Number helpers. Use bigint.' },
        { selector: 'MemberExpression[property.name=/^(toFixed|toPrecision)$/]', message: 'Money must not format floats.' },
        { selector: 'UnaryExpression[operator="+"]', message: 'Money must not coerce to number with unary +.' },
      ],
    },
  },
  {
    // cannot name one says why on an eslint-disable line. Anvil's world (world.ts) is one node and is exempt, as are tests.
    files: ['packages/settlement/evm/**/*.{ts,mts,cts}', 'apps/*/src/**/*.{ts,mts,cts}'],
    ignores: ['**/*.test.{ts,mts,cts}', 'packages/settlement/evm/world.ts', 'packages/settlement/evm/testing.ts'],
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    plugins: { holdback },
    rules: {
      'holdback/disable-with-reason': 'error',
      'no-restricted-syntax': [
        'error',
        {
          selector: `CallExpression:matches([callee.property.name=/^(${READS})$/], [callee.property.value=/^(${READS})$/]):matches([callee.object.property.name=/^(publicClient|client)$/], [callee.object.name=/^(publicClient|client)$/]):not(:has(> ObjectExpression:has(> Property[key.name="blockNumber"]:not([value.type="Identifier"][value.name="undefined"]))))`,
          message: 'A chain read names its block (T-232): pass blockNumber from chain.pinned or the receipt, or say why on an eslint-disable line.',
        },
        {
          selector: `VariableDeclarator:matches([init.property.name=/^(publicClient|${READS})$/], [init.name=/^(publicClient|client)$/])`,
          message: 'Read the chain through chain.publicClient itself, not an alias or an extracted method, so the read rule sees each read (T-232).',
        },
        {
          selector: 'ImportDeclaration[source.value="viem/actions"]',
          message: "viem's standalone actions take the client as an argument, past the read rule: call them on chain.publicClient (T-232).",
        },
        {
          selector: 'CallExpression[callee.property.name="request"]:has(Property[key.name="method"][value.value=/^eth_(call|estimateGas|getBalance|getTransactionCount|getStorageAt|getCode|getProof)$/])',
          message: "A raw JSON-RPC state read goes past the read rule: use viem's action with blockNumber (T-232).",
        },
      ],
    },
  },
  {
    files: ['apps/adjudicator/src/**/*.ts', 'packages/judgment/src/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: { 'no-console': ['error'] },
  },
);

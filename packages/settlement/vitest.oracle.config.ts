import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const core = (p: string) => fileURLToPath(new URL(`../core/src/${p}`, import.meta.url));

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  resolve: {
    alias: [
      { find: /^@holdback\/core$/, replacement: core('index.ts') },
      { find: /^@holdback\/core\/crypto$/, replacement: core('crypto/index.ts') },
      { find: /^@holdback\/core\/store$/, replacement: core('store/index.ts') },
    ],
  },
  test: {
    include: ['oracles/**/*.oracle.test.ts', 'evm/*.test.ts'],
    testTimeout: 300_000,
  },
});

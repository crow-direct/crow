import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = (p: string) => fileURLToPath(new URL(`./src/${p}`, import.meta.url));

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  resolve: {
    alias: [
      { find: /^@holdback\/core$/, replacement: src('index.ts') },
      { find: /^@holdback\/core\/crypto$/, replacement: src('crypto/index.ts') },
      { find: /^@holdback\/core\/store$/, replacement: src('store/index.ts') },
    ],
  },
  test: {
    include: ['oracles/**/*.oracle.test.ts', 'src/**/*.test.ts', '../settlement/sim/*.test.ts'],
    testTimeout: 300_000,
  },
});

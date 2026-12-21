import { createRequire } from 'node:module';

export { startLocalWorld } from '../../../examples/audit-deal.ts';
export { startSellerAdapter, DEFAULTS } from '../../../examples/seller-adapter.ts';
export { makeKeys } from '../../../examples/buyer-signer.ts';
export { preflightDelivery } from '../../../packages/judgment/dist/index.js';

const fromExamples = createRequire(new URL('../../../examples/package.json', import.meta.url));
export const { generatePrivateKey, privateKeyToAccount } = fromExamples('viem/accounts');

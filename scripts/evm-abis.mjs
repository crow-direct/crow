import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
export const SOURCES = {
  rules: ['HoldbackRules.sol', 'HoldbackRules'],
  token: ['TestUSDC.sol', 'TestUSDC'],
  escrow: ['AuthCaptureEscrow.sol', 'AuthCaptureEscrow'],
  multicall: ['LocalMulticall3.sol', 'LocalMulticall3'],
  collector: ['ERC3009PaymentCollector.sol', 'ERC3009PaymentCollector'],
};

const abis = Object.fromEntries(Object.entries(SOURCES).map(([k, [file, name]]) => [k, JSON.parse(readFileSync(join(root, 'contracts', 'out', file, `${name}.json`), 'utf8')).abi]));
writeFileSync(join(root, 'packages', 'settlement', 'evm', 'abis.json'), `${JSON.stringify(abis)}\n`);
console.log(`wrote packages/settlement/evm/abis.json (${Object.keys(abis).join(', ')})`);

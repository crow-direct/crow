import { oneVoice } from '../examples/voice.ts';

oneVoice('buy.mjs');
const SUBCOMMANDS = { pay: 'pay-from-wallet', record: 'deal-record' };
const word = process.argv[2];
const entry = Object.hasOwn(SUBCOMMANDS, word) ? SUBCOMMANDS[word] : 'buy-with-signer';
if (entry !== 'buy-with-signer') process.argv.splice(2, 1);
Object.defineProperty(globalThis, 'crowEntry', { value: entry, enumerable: false, configurable: false, writable: false });
if (entry === 'pay-from-wallet') await import('../examples/pay-from-wallet.ts');
else if (entry === 'deal-record') await import('../examples/deal-record.ts');
else await import('../examples/buy-with-signer.ts');

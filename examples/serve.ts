import { told } from './voice.ts';
import { readFileSync } from 'node:fs';
import { helpAsked } from './help.ts';
import { plain } from './plain.ts';
import { loadConfig, startSellerAdapter, stopOnSignals, type RunningAdapter } from './seller-adapter.ts';
import { knownPins } from './verify.ts';

const TEST_CHAINS: readonly unknown[] = [11155111, 31337];

export const USAGE = [
  'serve.mjs: sells your own work through Crow from one configuration file. Test tokens only.',
  'usage: node serve.mjs <seller.json>',
  '  The file names your API (sellerApi), your deal template (template) and the fields of an order (scope).',
  '  Environment: HOLDBACK_KEY (your signing key, or CROW_SIGNER_URL), HOLDBACK_OPERATORS (two or more, comma-separated),',
  '  and each variable the file names for a credential.',
  'guide: https://crow.direct/ref/serve.txt',
].join('\n');

export async function main(argv: readonly string[]): Promise<number | undefined> {
  const asked = helpAsked(argv);
  if (asked !== null) {
    (asked === 0 ? console.log : console.error)(USAGE);
    return asked;
  }
  const file = argv[0];
  if (argv.length !== 1 || file === undefined || file.startsWith('-')) {
    console.error(USAGE);
    return 2;
  }
  let adapter: RunningAdapter | undefined;
  stopOnSignals(() => adapter);
  try {
    const settings = loadConfig(file);
    if (!Object.hasOwn(JSON.parse(readFileSync(file, 'utf8')) as object, 'template')) {
      throw new Error(`${file}: template is required: serve.mjs carries no deal template, so name your own, with its scope`);
    }
    settings.reportSalt ??= false;
    for (const pin of knownPins()) {
      if (!TEST_CHAINS.includes(pin.domain.chainId)) {
        throw new Error(`chain ${plain(String(pin.domain.chainId)).slice(0, 20)} is not Sepolia (11155111) or a local chain (31337): this file moves test tokens only. Check HOLDBACK_DEPLOYMENT and HOLDBACK_CHAIN_ID`);
      }
    }
    adapter = await startSellerAdapter(settings, process.env);
  } catch (e) {
    console.error(`serve: ${plain(told(e))}`);
    return 2;
  }
  return undefined;
}

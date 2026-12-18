import { command } from './entry.ts';

export { command };

const ID = '0x5744dce2d35d087b9bf35bd4443a99807baa5bb2b94185c0b21505e0167309f7';

type Help = { what: string; usage: (me: string) => string[]; example: (me: string) => string };

const HELP = {
  'buy-with-signer': {
    what: 'buys one job from a seller that prices by quote: it asks for the price, stops for your approval, then funds the deal, follows it and opens the work.',
    usage: (me) => [
      `${me} <quote URL> <key store directory> '<scope as JSON>' <the most you pay, base units> [<defaults URL> [<options as JSON>]] [--expect-terms <file>] [--stop-after-funding]`,
      `${me} approve <key store directory> <commitment ID> <the most you pay, base units> [--stop-after-funding]`,
      `${me} resume <key store directory> [<commitment ID>] [--delivery <file>]`,
      `${me} abandon <key store directory> <commitment ID>`,
    ],
    example: (me) => `HOLDBACK_OPERATORS=$OP1,$OP2 ${me} https://seller.example/quote deal-1 '{"commit":"7c1e4b9a2d3f5068a1b2c3d4e5f60718293a4b5c","files":["contracts/Vault.sol"]}' 750000000 https://seller.example/defaults`,
  },
  'pay-from-wallet': {
    what: 'funds a deal from a wallet outside these tools: it writes the messages the wallet signs, checks a file where the wallet is, and funds with the signatures.',
    usage: (me) => [
      `${me} files <key store directory> <commitment ID>`,
      `${me} check <typed-data file> <terms file> <buyer's signing address> [--fee <to> <base units>] [--sim]`,
      `${me} fund <key store directory> <commitment ID> <funding signature> [<operator-fee signature>]`,
    ],
    example: (me) => `HOLDBACK_OPERATORS=$OP1,$OP2 ${me} files deal-1 ${ID}`,
  },
  'deal-record': {
    what: "writes one JSON record of a deal, read from every operator: the signed terms, each step, the checks and the judgment, and the settlement. It changes nothing on the operators.",
    usage: (me) => [`${me} <commitmentId> --as buyer|seller [--delivery <file>] [--settlement <file>] [--out <file>]`],
    example: (me) => `HOLDBACK_OPERATORS=$OP1,$OP2 ${me} ${ID} --as buyer --out record.json`,
  },
  'seller-adapter': {
    what: "sells your API's jobs on Crow: it serves /quote and /defaults, signs each offer, waits for the hold, runs the job and delivers the checked result.",
    usage: (me) => [`${me} <config.json> [--sim]`, '  The file names your API (sellerApi) and any setting you change; HOLDBACK_KEY and HOLDBACK_OPERATORS come from the environment, or --sim takes both from a running `pnpm sim`. A sample file: examples/seller-adapter.config.json.'],
    example: (me) => `${me} seller.json --sim`,
  },
  seal: {
    what: "delivers one file by hand: it encrypts it to the buyer and the deal's adjudicators, uploads it, and submits the delivery signed with HOLDBACK_KEY. The settlement layer takes one delivery a deal.",
    usage: (me) => [`${me} <terms.json> <file>`, `${me} <journal.json> <file> <commitment ID>`, '  terms.json is the offer you signed; the seller adapter\'s journal holds it too. HOLDBACK_KEY and HOLDBACK_OPERATORS come from the environment.'],
    example: (me) => `HOLDBACK_OPERATORS=$OP1,$OP2 ${me} seller-adapter.journal.json report.json ${ID}`,
  },
  'report-converter': {
    what: "turns one report in your API's own JSON shape into your deal template's JSON, by a mapping file and no code, and prints it.",
    usage: (me) => [`${me} <mapping.json> <report.json>`],
    example: (me) => `${me} fixtures/data/audit-report/seller-shape-a.mapping.json report.json`,
  },
  'seller-adapter-stub': {
    what: "runs a stub of a seller's own API on port 8790, with the three calls the seller adapter makes (POST /quote, POST /jobs, GET /jobs/<id>/result), on test data only.",
    usage: (me) => [`${me}`],
    example: (me) => `${me}`,
  },
} satisfies Record<string, Help>;

const isHelp = (a: string | undefined) => a === '--help' || a === '-h';
export const helpAsked = (args: readonly string[]): 0 | 2 | null => (isHelp(args[0]) ? 0 : args.some(isHelp) ? 2 : null);

export function help(name: keyof typeof HELP, from: string): string {
  const h: Help = HELP[name];
  const me = command(name, from);
  const [first, ...more] = h.usage(me);
  return [`${name}: ${h.what}`, `usage: ${first}`, ...more.map((l) => (l.startsWith('  ') ? l : `       ${l}`)), `example: ${h.example(me)}`].join('\n');
}


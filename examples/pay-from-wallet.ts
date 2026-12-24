import { told } from './voice.ts';
import { readFileSync } from 'node:fs';
import { loadKeys, printable } from './buyer-signer.ts';
import { command as commandFor, help, helpAsked } from './help.ts';
import { checkPaymentFile, commitmentIdOf, envDeploymentPin, knownPins, pinOf, Refusal } from './verify.ts';
import { SEPOLIA } from './deployments.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const args = process.argv.slice(2);
const flag = (name: string, n: number) => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args.splice(i, n + 1).slice(1);
};
const fee = flag('--fee', 2), sim = flag('--sim', 0) !== undefined;
const [command, a, b, c, d] = args;
const out = (x: unknown) => console.log(printable(JSON.stringify(x)));
const expect = () => ({ expect: JSON.parse(process.env['CROW_EXPECT'] || '{}') });
const usage = help('pay-from-wallet', import.meta.url);

try {
  const asked = helpAsked(process.argv.slice(2));
  if (asked !== null) {
    (asked === 0 ? console.log : console.error)(usage);
    process.exitCode = asked;
  } else if (command === 'files' && a && b) {
    const signer = await loadKeys(a, b, { ...expect(), log: () => {} });
    for (const f of await signer.fundingFiles(b)) out({ sign: f.path, digest: f.digest, check: f.check, summary: f.summary });
    console.error('Where the wallet is, run each check above and sign only a file it passes, whose digest the wallet shows.');
  } else if (command === 'fund' && a && b && c) {
    const signer = await loadKeys(a, b, expect());
    const paid = await signer.agreeAndFund(b, { funding: c, operatorFee: d });
    out({ funded: signer.commitmentId, paid: paid.total, from: signer.paymentAddress });
    console.error(`Funded. Follow the deal with: ${commandFor('buy-with-signer', import.meta.url)} resume ${a}`);
  } else if (command === 'check' && a && b && c) {
    if (fee && !(/^0x[0-9a-fA-F]{40}$/.test(fee[0] ?? '') && /^(0|[1-9][0-9]*)$/.test(fee[1] ?? ''))) throw new Refusal('refusing to sign: --fee takes the fee\'s recipient (an address) and its amount (base units as a decimal string)');
    const env = process.env['HOLDBACK_DEPLOYMENT'];
    const pin = sim ? knownPins()[0]! : env ? (envDeploymentPin(JSON.parse(env)) ?? pinOf(SEPOLIA!)) : SEPOLIA ? pinOf(SEPOLIA) : (() => { throw new Error('no deployment pinned: set HOLDBACK_DEPLOYMENT, or pass --sim'); })();
    const file = JSON.parse(readFileSync(a, 'utf8')) as J;
    const { id, signatures: _s, ...terms } = JSON.parse(readFileSync(b, 'utf8')) as J; // eslint-disable-line @typescript-eslint/no-unused-vars
    if (id !== undefined && String(id).toLowerCase() !== commitmentIdOf(terms)) throw new Refusal('refusing to sign: the terms file names a commitment ID its terms do not hash to');
    const kind = /TransferWithAuthorization|TransferAuthorization/.test(String(file.primaryType)) ? 'operator-fee' : 'funding';
    const r = checkPaymentFile(file, terms, { kind, domain: pin.domain, chain: pin.chain, buyer: c, token: pin.token, ...(fee ? { operatorFee: { to: fee[0]!, amount: fee[1]! } } : {}) });
    out({ ok: true, kind, digest: r.digest, summary: r.summary });
  } else {
    console.error(usage);
    process.exitCode = 2;
  }
} catch (e) {
  console.error(printable(told(e)));
  process.exitCode = e instanceof Refusal ? 3 : 1;
}

import { readFileSync } from 'node:fs';
import { plain } from '@holdback/testkit';
import { help, helpAsked } from './help.ts';
import type { Hex } from 'viem';
import { pinnedSeller, signerFor } from './seller-adapter.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const USAGE = help('seal', import.meta.url);

function termsFrom(path: string, commitmentId: string | undefined): J {
  const doc = JSON.parse(readFileSync(path, 'utf8'));
  if (doc === null || typeof doc !== 'object' || !('deals' in doc)) return doc;
  if (!commitmentId) throw new Error(`${path} is a journal: name the commitment ID too`);
  const deal = Object.hasOwn(doc.deals, commitmentId.toLowerCase()) ? doc.deals[commitmentId.toLowerCase()] : undefined;
  if (!deal) throw new Error(`${path} holds no deal ${commitmentId}`);
  return deal.terms;
}

const [termsFile, file, commitmentId] = process.argv.slice(2);
const asked = helpAsked(process.argv.slice(2));
if (asked !== null || !termsFile || !file) {
  (asked === 0 ? console.log : console.error)(USAGE);
  process.exit(asked ?? 2);
}
try {
  const operators = (process.env['HOLDBACK_OPERATORS'] ?? 'http://127.0.0.1:8787,http://127.0.0.1:8788').split(',').filter(Boolean);
  const { pin } = await pinnedSeller(operators, process.env['HOLDBACK_KEY']);
  const terms = termsFrom(termsFile, commitmentId);
  const signer = signerFor(process.env['HOLDBACK_KEY'] as Hex, operators, pin, terms);
  const state = await signer.deliver(terms, new Uint8Array(readFileSync(file)));
  console.log(JSON.stringify({ escrowState: state.escrowState }));
} catch (e) {
  console.error(`seal: ${plain((e as Error).message)}`);
  process.exit(2);
}

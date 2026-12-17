import { told } from './voice.ts';
import { readFileSync } from 'node:fs';
import { command, help, helpAsked } from './help.ts';
import { endProcess, keepRecords, saveWork } from './deal-files.ts';
import { defaultOperators, FaucetLimited, loadKeys, makeKeys, openDeals, printable, sellerOf, type BuyerSigner, type Offer } from './buyer-signer.ts';
import { releaseList, releaseNotice, releasesUrl } from './release.ts';
import { jcs } from './verify.ts';
const args = process.argv.slice(2), stop = args.includes('--stop-after-funding'), at = args.indexOf('--expect-terms'), termsFile = at >= 0 ? args[at + 1] : undefined, dl = args.indexOf('--delivery'), deliveryFile = dl >= 0 ? args[dl + 1] : undefined;
const [first, store, third, fourth, defaults, options] = args.filter((a, i) => a !== '--stop-after-funding' && (at < 0 || (i !== at && i !== at + 1)) && (dl < 0 || (i !== dl && i !== dl + 1))); const usage = help('buy-with-signer', import.meta.url), asked = helpAsked(args);
if (asked !== null || first === undefined || (first === 'resume' && !store)) { (asked === 0 ? console.log : console.error)(usage); process.exit(asked ?? 2); } else if (at >= 0 && (!termsFile || termsFile.startsWith('--'))) throw new Error('--expect-terms takes the path of your terms file'); else if (first !== 'resume' && !/^[0-9]+$/.test(fourth ?? '')) throw new Error(`the most you pay is base units as a decimal string, the fourth argument\n${usage}`);
const say = (x: unknown) => console.error(printable(JSON.stringify(x))), records = keepRecords(say, { end: () => void tellOnce().then(endProcess) }), expect = () => ({ expect: JSON.parse(process.env['CROW_EXPECT'] || '{}') }), sh = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`), approveOf = (id: string) => [...['HOLDBACK_OPERATORS', 'CROW_EXPECT'].filter((k) => process.env[k]).map((k) => `${k}=${sh(process.env[k]!)}`), command('buy-with-signer', import.meta.url), 'approve', sh(store!), id, fourth!, ...(stop ? ['--stop-after-funding'] : [])].join(' ');
const finish = async (s: BuyerSigner) => { const handed = deliveryFile ? JSON.parse(readFileSync(deliveryFile, 'utf8')) : undefined, done = await s.openDelivery(s.commitmentId!, { onReport: say, ...(handed ? { delivery: handed } : {}) }), deal = { store: store!, commitmentId: s.commitmentId! }, saved = await saveWork({ ...deal, work: done.work, format: s.shownOffer?.deliverable?.format, signedSha256: done.settlement?.deliveryHash ? handed.plaintextSha256 : undefined }); console.log(printable(JSON.stringify({ commitmentId: s.commitmentId, buyer: s.address, paid: s.paid?.total, outcome: done.outcome, ...(done.settlement ? { settlement: done.settlement } : {}), work: done.work, transactions: done.transactions, saved }))); records.add({ ...deal, record: () => s.record() }); };
let releaseTold: Promise<void> | undefined; const readList = () => releaseList(releasesUrl(defaultOperators(), process.env['CROW_RELEASES_URL'])), list = first === 'approve' || first === 'resume' ? undefined : readList(); const testFunds = (s: BuyerSigner, amount: string) => s.testFunds(amount).then(() => true, async (e: unknown) => { if (!(e instanceof FaucetLimited)) throw e; await tellOnce(false); console.error(printable(`Stopped: the faucet refused a grant (429: ${e.detail}). It grants again ${e.retryAfterSec === null ? 'within the hour' : `in ${e.retryAfterSec} s`}. Nothing is signed or paid. Then, before offerExpiresAt, run: ${approveOf(s.commitmentId!)}`)); process.exitCode = 1; return false; });
const pay = async (s: BuyerSigner, offer: Offer, budget: string) => {
  if (BigInt(offer.fees.total.amount) > BigInt(budget)) throw new Error(`the offer costs ${offer.fees.total.amount} base units, above ${budget}`);
  if (!s.paid && s.paymentAddress !== s.address) { await s.checkOffer(offer.commitmentId, offer); if (!(await testFunds(s, offer.fees.total.amount))) return; for (const f of await s.fundingFiles(offer.commitmentId)) say({ sign: f.path, digest: f.digest, check: f.check, summary: f.summary }); await tellOnce(false); console.error(printable(`Stopped for the payment address's signatures: nothing is paid. Where the wallet that holds ${s.paymentAddress} is, run each file's check above (with the terms file beside it) and sign only a file it passes, whose digest the wallet shows; then run: ${[...['HOLDBACK_OPERATORS', 'CROW_EXPECT'].filter((k) => process.env[k]).map((k) => `${k}=${sh(process.env[k]!)}`), command('pay-from-wallet', import.meta.url)].join(' ')} fund ${sh(store!)} ${offer.commitmentId} <funding signature> [<operator-fee signature>]`)); return void (process.exitCode = 4); }
  if (!s.paid) { await s.checkOffer(offer.commitmentId, offer); if (!(await testFunds(s, offer.fees.total.amount))) return; say({ funded: offer.commitmentId, paid: (await s.agreeAndFund(offer.commitmentId)).total }); }
  if (!stop) await finish(s);
};
if (first === 'resume') { const deals = third ? [await loadKeys(store!, third, expect())] : await openDeals(store!, expect()); if (deals.length === 0) console.error(printable(`No open deal in ${store}: no funded deal there is waiting for its outcome. To follow a deal again, or to open late work with --delivery, name it: ${command('buy-with-signer', import.meta.url)} resume ${sh(store!)} <commitment ID>`)); const failed = (await Promise.allSettled(deals.map(finish))).filter((r): r is PromiseRejectedResult => r.status === 'rejected'); for (const f of failed) say({ error: told(f.reason) }); process.exitCode = failed.length > 0 ? 1 : 0; } else if (first === 'approve') {
  if (!/^0x[0-9a-fA-F]{64}$/.test(third ?? '') || !/^[0-9]+$/.test(fourth ?? '')) throw new Error(`approve takes <key store directory> <commitment ID> <the most you pay, base units>\n${usage}`);
  const signer = await loadKeys(store!, third!, expect()), shown = signer.shownOffer;
  if (shown?.commitmentId !== third!.toLowerCase()) throw new Error(`no stop showed ${third} with a key in ${store}: nothing is approved`);
  await pay(signer, shown, fourth!);
} else {
  if (printable(store!) !== store) throw new Error('the key store path holds a control or invisible character: pick a path the approve line can carry');
  let own = termsFile ? JSON.parse(readFileSync(termsFile, 'utf8')) : undefined; const keys = ['deliverable', 'checks', 'rubric', 'timing', 'fee', 'adjudicators', 'maxSubmissions', 'price', 'seller'];
  if (termsFile && (own === null || typeof own !== 'object' || Array.isArray(own) || Object.keys(own).some((k) => !keys.includes(k)))) throw new Error(`the expected terms in ${termsFile} are not an object of ${keys.join(', ')}: a misspelt term must not be dropped unseen`);
  const missing = own && ['offerExpiresInSec', 'fundWithinSec', 'deliverWithinSec', 'judgeWithinSec', 'fallbackWithinSec', 'appealWindowSec', 'appealDecideSec'].map((w) => `timing.${w}`).concat(['fee', 'adjudicators.primary', 'adjudicators.fallback', 'adjudicators.appeal', 'maxSubmissions']).filter((f) => f.split('.').reduce((o: any, k) => o?.[k], own) === undefined); // eslint-disable-line @typescript-eslint/no-explicit-any
  if (missing?.length) throw new Error(`the expected terms in ${termsFile} do not name ${missing.join(', ')}: a file that approves in one run states every term but the price`);
  const signer = await makeKeys(store!, { quoteCredentialEnv: process.env['CROW_QUOTE_CREDENTIAL'] ? 'CROW_QUOTE_CREDENTIAL' : undefined, paymentAddress: process.env['CROW_PAYMENT_ADDRESS'] || undefined, seller: sellerOf(process.env['CROW_SELLER'] || undefined, own?.seller), ...expect() }); if (own) own = await signer.inToken(own);
  const quote = await signer.quote(first!, JSON.parse(third!), options ? JSON.parse(options) : undefined);
  const offer = await signer.readOffer(quote.commitmentId, own ? { defaults: own } : defaults ? { defaults } : {});
  const differences = [...(offer.differences ?? []), ...(['price'] as const).filter((f) => own?.[f] !== undefined && jcs(own[f]).toLowerCase() !== jcs(offer[f]).toLowerCase()).map((f) => ({ field: f, old: own[f], new: offer[f] }))];
  if (BigInt(offer.fees.total.amount) > BigInt(fourth!)) {
    console.log(printable(JSON.stringify({ approval: 'over-budget', budget: fourth, ...offer, differences }))); console.error(printable(`The offer costs ${offer.fees.total.amount} base units, above ${fourth}: nothing is signed or paid.`)); process.exitCode = 1;
  } else if (own && differences.length === 0) await pay(signer, offer, fourth!);
  else {
    const approve = approveOf(offer.commitmentId);
    console.log(printable(JSON.stringify({ approval: 'needed', budget: fourth, ...offer, differences, approve })));
    const clock = differences.filter((d) => ['createdAt', 'settlementTime'].includes(d.field)), terms = differences.filter((d) => !clock.includes(d)); await tellOnce(false); console.error(printable(`Stopped before funding: nothing is signed or paid. ${terms.length} ${terms.length === 1 ? 'difference' : 'differences'} from ${own ? 'your terms' : defaults ? "the seller's defaults" : 'no defaults (none given)'}${terms.length ? `: ${terms.map((d) => d.field).join(', ')}` : ''}${clock.length ? `; against the clock: ${clock.map((d) => d.field).join(', ')} (see timeline)` : ''}. To fund exactly this offer, run:`)); console.error(printable(approve));
    process.exitCode = 3;
  }
} await records.end(); await tellOnce();
function tellOnce(ended = true): Promise<void> { return (releaseTold ??= tellRelease(ended).catch(() => undefined)); }
async function tellRelease(ended: boolean): Promise<void> {
  const line = await releaseNotice(list ?? readList(), async () => ended && !process.exitCode && (await openDeals(store!, expect())).length === 0);
  if (line) console.error(printable(line));
}

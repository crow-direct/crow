import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStorage, PublicWorld } from '@holdback/demo-cloud';
import nacl from 'tweetnacl';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { wordsIn } from './answers.ts';
import { Agent } from './agent.ts';
import { loadKeys, makeKeys, sellerOf } from './buyer-signer.ts';
import { serveTwoOrigins, type TwoOrigins } from './two-origins.ts';
import { checkPaymentFile, Refusal, SIMCHAIN_DOMAIN } from './verify.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const PRICE = { token: 'tUSD', amount: '25000000' };
const DELIVERABLE = { kind: 'dataset', description: 'customers.csv, one row per customer', format: 'text/csv' };
const CHECKS = [
  { id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', 'email'] },
  { id: 'rows', type: 'row_count_range', required: true, min: 3, max: 3 },
];
const TIMING = { judgeWithinSec: 60, fallbackWithinSec: 60, appealWindowSec: 0, appealDecideSec: 60 };
const CSV = 'customer_id,email\n1,ada@example.com\n2,alan@example.com\n3,grace@example.com\n';
const TOTAL = '26010000';
const fresh = () => privateKeyToAccount(generatePrivateKey()).address.toLowerCase();

let demo: TwoOrigins;
const stores: string[] = [];
const store = () => {
  const dir = mkdtempSync(join(tmpdir(), 'buyer-signer-addresses-'));
  stores.push(dir);
  return dir;
};

type SellerOptions = { payout?: string; payment?: (asked: J) => string | undefined; price?: J; work?: string };
type Seller = { quoteUrl: string; address: string; asked: J[]; set(o: SellerOptions): void; forget(): void; close(): Promise<void> };
async function serveSeller(operators: string[]): Promise<Seller> {
  const agent = new Agent(operators, generatePrivateKey(), nacl.randomBytes(32));
  await agent.call('POST', '/v1/faucet', { address: agent.address });
  const found = await agent.trusted('/.well-known/holdback.json', (x) => ({ clubId: x.demo.clubId, adjudicators: x.demo.adjudicators }));
  const role = (r: string): string => found.adjudicators.find((a: J) => a.role === r).address;
  const adjudicators = { primary: role('primary'), fallback: role('fallback'), appeal: role('appeal') };
  let open = true;
  let o: SellerOptions = {};
  const asked: J[] = [];
  const watching = new Set<string>();
  const deliverWhenHeld = async (id: `0x${string}`, terms: J, work: string) => {
    watching.add(id);
    while (open && watching.has(id)) {
      const s = await agent.call('GET', `/v1/commitments/${id}`);
      if (s.escrowState === 'Held') {
        watching.delete(id);
        return void (await agent.deliver(terms, new TextEncoder().encode(work)));
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString()) as J;
    asked.push(body);
    try {
      const paymentAddress = o.payment ? o.payment(body) : body.buyerPaymentAddress;
      const offer = await agent.offerDirect({
        template: 'checks-only', clubId: found.clubId, seller: agent.address, buyer: { address: body.buyer, encryptionPublicKey: body.buyerEncryptionPublicKey, ...(paymentAddress ? { paymentAddress } : {}) },
        ...(o.payout ? { sellerPayoutAddress: o.payout } : {}), adjudicators, price: o.price ?? PRICE, deliverable: DELIVERABLE, checks: CHECKS, timing: TIMING, ...(o.work ? { cureCap: 0 } : {}),
      });
      void deliverWhenHeld(offer.id, offer.terms, o.work ?? CSV).catch(() => undefined);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ commitmentId: offer.id, price: offer.terms.price, fees: null, expiresAt: offer.terms.timing.offerExpiresAt }));
    } catch (e) {
      res.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify({ type: 'offer_failed', detail: String((e as Error).message).slice(0, 200) }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    quoteUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/quote`, address: agent.address, asked,
    set: (x) => void (o = x),
    forget: () => watching.clear(),
    close: async () => {
      open = false;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
    },
  };
}

let seller: Seller;
let aheadMs = 0;
beforeAll(async () => {
  const world = await PublicWorld.open({ storage: new MemoryStorage(), env: { OPERATOR_FEE_BPS: '1', OPERATOR_FEE_MIN: '10000' }, faucetPerClient: 100, now: () => Date.now() + aheadMs });
  demo = await serveTwoOrigins(world, { tickMs: 100 });
  seller = await serveSeller(demo.urls);
});
afterEach(() => seller.forget());
afterAll(async () => {
  await seller.close();
  await demo.close();
  for (const dir of stores) rmSync(dir, { recursive: true, force: true });
});
const balance = async (address: string) => ((await (await fetch(`${demo.urls[1]}/v1/balances/${address}`)).json()) as { amount: string }).amount;
const refusal = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as Error);

describe('buyer-signer.ts and the two money addresses (ADR-0033)', () => {
  it('without a payment address the signer says in one line that the signing address pays, and the quote names none', async () => {
    const lines: string[] = [];
    seller.set({});
    const signer = await makeKeys(store(), { operators: demo.urls, log: (l) => lines.push(l) });
    expect(signer.paymentAddress).toBe(signer.address);
    await signer.quote(seller.quoteUrl, 'rows');
    expect(lines).toEqual([`Payment address: not set. The signing address ${signer.address} funds the hold, and refunds return to it.`]);
    expect(seller.asked.at(-1)).not.toHaveProperty('buyerPaymentAddress');
  });

  it('a payment address given to makeKeys is saved in the key file, sent with the quote, and shown in the offer with the seller\'s payout address and the five fields T-332 left out', async () => {
    const payment = fresh(), payout = fresh();
    const lines: string[] = [];
    seller.set({ payout });
    const dir = store();
    const signer = await makeKeys(dir, { operators: demo.urls, paymentAddress: payment.toUpperCase().replace('0X', '0x'), log: (l) => lines.push(l) });
    expect(signer.paymentAddress).toBe(payment);
    expect(JSON.parse(readFileSync(join(dir, `${signer.address}.json`), 'utf8')).paymentAddress).toBe(payment);
    const quote = await signer.quote(seller.quoteUrl, 'rows');
    expect(seller.asked.at(-1).buyerPaymentAddress).toBe(payment);
    expect(lines[0]).toBe(`Payment address: ${payment} funds the hold and the operator fee, and refunds return to it. The signing address ${signer.address} receives none of the deal's money.`);
    const offer = await signer.readOffer(quote.commitmentId);
    expect(offer).toMatchObject({
      buyerPaymentAddress: payment, sellerPayoutAddress: payout, seller: seller.address, schemaVersion: '0.9', remedy: { onReject: 'full_refund' },
      nonce: expect.stringMatching(/^0x[0-9a-f]{64}$/), createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/), token: { id: 'tUSD', symbol: 'tUSD', decimals: 6 },
    });
    await expect(signer.checkOffer(quote.commitmentId, { ...offer, sellerPayoutAddress: payout })).resolves.toMatchObject({ sellerPayoutAddress: payout });
  });

  it('checkOffer refuses terms whose payment address is not the one in the key file (attack: the seller or a prepare substitutes it)', async () => {
    const mine = fresh(), theirs = fresh();
    seller.set({ payment: () => theirs });
    const signer = await makeKeys(store(), { operators: demo.urls, paymentAddress: mine, log: () => {} });
    const quote = await signer.quote(seller.quoteUrl, 'rows');
    const offer = await signer.readOffer(quote.commitmentId);
    expect(offer.buyerPaymentAddress).toBe(theirs);
    const e = await refusal(signer.checkOffer(quote.commitmentId, offer));
    expect(e).toBeInstanceOf(Refusal);
    expect(e!.message).toBe(`refusing to sign: buyerPaymentAddress is "${theirs}", not the approved "${mine}"`);
    const plain = await makeKeys(store(), { operators: demo.urls, log: () => {} });
    const q2 = await plain.quote(seller.quoteUrl, 'rows');
    const e2 = await refusal(plain.checkOffer(q2.commitmentId, await plain.readOffer(q2.commitmentId)));
    expect(e2!.message).toMatch(/^refusing to sign: buyerPaymentAddress is /);
  });

  it('checkOffer refuses an offer whose payout address is not the one the buyer approved', async () => {
    const payout = fresh(), approvedPayout = fresh();
    seller.set({ payout });
    const signer = await makeKeys(store(), { operators: demo.urls, log: () => {} });
    const quote = await signer.quote(seller.quoteUrl, 'rows');
    const offer = await signer.readOffer(quote.commitmentId);
    const e = await refusal(signer.checkOffer(quote.commitmentId, { ...offer, sellerPayoutAddress: approvedPayout }));
    expect(e).toBeInstanceOf(Refusal);
    expect(e!.message).toBe(`refusing to sign: sellerPayoutAddress is "${payout}", not the approved "${approvedPayout}"`);
  });

  it('readOffer warns, and refuses nothing, when the payout address is an adjudicator or the zero address', async () => {
    const found = (await (await fetch(`${demo.urls[0]}/.well-known/holdback.json`)).json()) as J;
    const primary = found.demo.adjudicators.find((a: J) => a.role === 'primary').address.toLowerCase();
    for (const [payout, warning] of [[primary, "the payout address is the deal's primary adjudicator"], [`0x${'0'.repeat(40)}`, 'the payout address is the zero address']] as const) {
      seller.set({ payout });
      const lines: string[] = [];
      const signer = await makeKeys(store(), { operators: demo.urls, log: (l) => lines.push(l) });
      const quote = await signer.quote(seller.quoteUrl, 'rows');
      await expect(signer.readOffer(quote.commitmentId)).resolves.toMatchObject({ sellerPayoutAddress: payout });
      expect(lines.some((l) => l.startsWith('Warning: ') && l.includes(warning))).toBe(true);
    }
  });

  it('refuses an offer in another token than the settlement layer holds, naming the field', async () => {
    seller.set({ price: { token: 'XUSD', amount: '25000000' } });
    const signer = await makeKeys(store(), { operators: demo.urls, log: () => {} });
    const e = await refusal(signer.quote(seller.quoteUrl, 'rows'));
    expect(e!.message).toBe("the seller's quote route answered 502");
    expect(wordsIn(e)).toMatch(/ sent these words, which nobody has checked: "POST \/v1\/commitments: invalid_terms: .*\(the field price\.token\)"/);
  });

  it('a deal whose payout address differs from the seller\'s signing key releases to the payout address; the signing key receives nothing, and the deal record shows who was paid', async () => {
    const payout = fresh();
    seller.set({ payout });
    const signer = await makeKeys(store(), { operators: demo.urls, log: () => {} });
    const quote = await signer.quote(seller.quoteUrl, 'rows');
    const offer = await signer.readOffer(quote.commitmentId);
    await signer.checkOffer(quote.commitmentId, { ...offer, sellerPayoutAddress: payout });
    await signer.testFunds(TOTAL);
    const sellerBefore = await balance(seller.address);
    await signer.agreeAndFund(quote.commitmentId);
    const done = await signer.openDelivery(quote.commitmentId, { timeoutMs: 30_000, pollMs: 200 });
    expect(done.outcome).toBe('Released');
    expect(done.work).toBe(CSV);
    expect(await balance(payout)).toBe(PRICE.amount);
    expect(await balance(seller.address)).toBe(sellerBefore);
    const record = await signer.record();
    expect(record.row).toMatchObject({ buyer: signer.address, seller: seller.address, buyerPaymentAddress: signer.address, sellerPayoutAddress: payout, paidTo: payout, refundedTo: null, outcome: 'Released' });
    expect(record.checks.find((c) => c.check === 'postings follow the outcome')?.ok).toBe(true);
    expect(record.checks.find((c) => c.check === 'signing addresses receive nothing')?.ok).toBe(true);
    expect(JSON.stringify(record)).not.toContain(JSON.parse(readFileSync(join(signer.store, `${signer.address}.json`), 'utf8')).encryptionSecretKey);
  }, 60_000);
});

const wallet = (key: `0x${string}`) => {
  const account = privateKeyToAccount(key);
  return { address: account.address.toLowerCase(), sign: (path: string) => account.signTypedData(JSON.parse(readFileSync(path, 'utf8'))), signFile: (file: J) => account.signTypedData(file) };
};
async function readyToFund(pay: { address: string }, o: SellerOptions = {}) {
  seller.set(o);
  const signer = await makeKeys(store(), { operators: demo.urls, paymentAddress: pay.address, log: () => {} });
  const quote = await signer.quote(seller.quoteUrl, 'rows');
  await signer.checkOffer(quote.commitmentId, await signer.readOffer(quote.commitmentId));
  await signer.testFunds(TOTAL);
  return { signer, id: quote.commitmentId };
}
const stateOf = async (id: string) => ((await (await fetch(`${demo.urls[0]}/v1/commitments/${id}`)).json()) as { escrowState: string }).escrowState;

describe('a wallet outside the signer pays (ADR-0033 §3)', () => {
  it('the signer writes the funding and the operator fee as eth_signTypedData_v4 files; signed from the files alone, they fund the deal from the payment address, and the signing key holds nothing at any step', async () => {
    const pay = wallet(generatePrivateKey());
    const { signer, id } = await readyToFund(pay);
    const signingBefore = '0';
    expect(await balance(signer.address)).toBe(signingBefore);
    expect(await balance(pay.address)).toBe(TOTAL);
    await expect(signer.agreeAndFund(id)).rejects.toThrow(/call fundingFiles/);
    const files = await signer.fundingFiles(id);
    expect(files.map((f) => f.name)).toEqual(['funding', 'operator-fee']);
    for (const f of files) {
      const file = JSON.parse(readFileSync(f.path, 'utf8')) as J;
      expect(Object.keys(file).sort()).toEqual(['domain', 'message', 'primaryType', 'types']);
      expect(file.types.EIP712Domain.map((x: J) => x.name)).toEqual(['name', 'version', 'chainId', 'verifyingContract']);
      expect(file.message.from).toBe(pay.address);
      expect(f.summary).toContain(`${pay.address} pays `);
      expect(f.summary).toContain(`for deal ${id} only`);
    }
    expect(JSON.parse(readFileSync(files[0]!.path, 'utf8')).message).toMatchObject({ commitmentId: id, value: '26000000', token: 'tUSD' });
    expect(files[1]!.summary).toMatch(/pays 10000 base units of tUSD \(0\.010000 tUSD\) to 0x[0-9a-f]{40}, the operator's fee/);
    expect((await signer.fundingFiles(id)).map((f) => f.digest)).toEqual(files.map((f) => f.digest));
    const paid = await signer.agreeAndFund(id, { funding: await pay.sign(files[0]!.path), operatorFee: await pay.sign(files[1]!.path) });
    expect(paid.total).toEqual({ token: 'tUSD', amount: TOTAL });
    expect(await stateOf(id)).toBe('Held');
    expect(await balance(pay.address)).toBe('0');
    expect(await balance(signer.address)).toBe(signingBefore);
    const done = await signer.openDelivery(id, { timeoutMs: 30_000, pollMs: 200 });
    expect(done).toMatchObject({ outcome: 'Released', work: CSV });
    expect(await balance(signer.address)).toBe(signingBefore);
    expect((await signer.record()).row).toMatchObject({ buyerPaymentAddress: pay.address, paidTo: seller.address, refundedTo: null });
  }, 60_000);

  it('refuses a signature that is not the payment address\'s, one for another deal, and one for more than the approved total, and sends nothing', async () => {
    const pay = wallet(generatePrivateKey()), stranger = wallet(generatePrivateKey());
    const { signer, id } = await readyToFund(pay);
    const [funding, fee] = await signer.fundingFiles(id);
    const feeSig = await pay.sign(fee!.path);
    let held = await balance(pay.address);
    const refused = async (sigs: J, why: RegExp) => {
      const e = await refusal(signer.agreeAndFund(id, sigs));
      expect(e).toBeInstanceOf(Refusal);
      expect(e!.message).toMatch(why);
      expect(await stateOf(id)).toBe('AcceptedByAdjudicator');
      expect(await balance(pay.address)).toBe(held);
    };
    await refused({ funding: await stranger.sign(funding!.path), operatorFee: feeSig }, new RegExp(`fund\\.signature signature recovers to ${stranger.address} over this deal's message, not to ${pay.address}`));
    const other = await readyToFund(pay);
    held = await balance(pay.address);
    const [otherFunding] = await other.signer.fundingFiles(other.id);
    const otherFile = JSON.parse(readFileSync(otherFunding!.path, 'utf8'));
    await refused({ funding: await pay.signFile(otherFile), operatorFee: feeSig }, /fund\.signature signature recovers to 0x[0-9a-f]{40} over this deal's message, not to/);
    await refused({ funding: await pay.signFile(otherFile), operatorFee: feeSig, signed: { funding: otherFile } }, /^refusing to sign: the signed funding message is for another deal/);
    const more = JSON.parse(readFileSync(funding!.path, 'utf8'));
    more.message.value = '99000000';
    await refused({ funding: await pay.signFile(more), operatorFee: feeSig }, /fund\.signature signature recovers to 0x[0-9a-f]{40} over this deal's message, not to/);
    await refused({ funding: await pay.signFile(more), operatorFee: feeSig, signed: { funding: more } }, /^refusing to sign: the signed funding message pays 99000000 base units, more than the approved 26000000$/);
    await refused({ funding: '0x1234', operatorFee: feeSig }, /the funding signature is missing or not 65 bytes/);
    await refused({ funding: await pay.sign(funding!.path) }, /the operator-fee signature is missing/);
    await expect(signer.agreeAndFund(id, { funding: await pay.sign(funding!.path), operatorFee: feeSig, signed: { funding: JSON.parse(readFileSync(funding!.path, 'utf8')) } })).resolves.toMatchObject({ total: { amount: TOTAL } });
    expect(await stateOf(id)).toBe('Held');
  }, 60_000);

  it('as a person runs it: the buyer\'s command stops with exit status 4 and the files, the holder checks a file alone, signs both, funds, and resumes to the work', async () => {
    seller.set({});
    const pay = wallet(generatePrivateKey());
    const dir = store();
    const here = (f: string) => fileURLToPath(new URL(f, import.meta.url));
    const node = (args: string[], env: Record<string, string> = {}) => new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const child = spawn(process.execPath, args, { env: { ...process.env, HOLDBACK_OPERATORS: demo.urls.join(','), ...env } });
      let out = '', err = '';
      child.stdout.on('data', (x: Buffer) => (out += x.toString()));
      child.stderr.on('data', (x: Buffer) => (err += x.toString()));
      child.on('exit', (code) => resolve({ code, out, err }));
    });
    const stopped = await node([here('./buy-with-signer.ts'), seller.quoteUrl, dir, JSON.stringify('rows'), TOTAL, '--stop-after-funding'], { CROW_PAYMENT_ADDRESS: pay.address });
    expect(stopped.code, stopped.err).toBe(3);
    const shown = JSON.parse(stopped.out) as J;
    expect(shown).toMatchObject({ approval: 'needed', buyerPaymentAddress: pay.address });
    const files = await node([here('./buy-with-signer.ts'), 'approve', dir, shown.commitmentId, TOTAL, '--stop-after-funding']);
    expect(files.code, files.err).toBe(4);
    const lines = files.err.trimEnd().split('\n');
    const signs = lines.filter((l) => l.startsWith('{"sign":')).map((l) => JSON.parse(l) as { sign: string; summary: string });
    expect(signs.map((s) => s.sign.split('.').slice(-3, -2)[0])).toEqual(['funding', 'operator-fee']);
    expect(lines.at(-1)).toMatch(new RegExp(`Stopped for the payment address's signatures: nothing is paid\\. .* node examples/pay-from-wallet\\.ts fund ${dir} ${shown.commitmentId} <funding signature> \\[<operator-fee signature>\\]$`));
    expect(await stateOf(shown.commitmentId)).toBe('AcceptedByAdjudicator');
    const termsFile = join(store(), 'terms.json');
    writeFileSync(termsFile, JSON.stringify(await (await fetch(`${demo.urls[1]}/v1/commitments/${shown.commitmentId}/terms`)).json()));
    const buyerAddress = readdirSync(dir).find((f) => /^0x[0-9a-f]{40}\.json$/.test(f))!.slice(0, 42);
    const checked = await node([here('./pay-from-wallet.ts'), 'check', signs[0]!.sign, termsFile, buyerAddress, '--sim']);
    expect(checked.code, checked.err).toBe(0);
    expect(JSON.parse(checked.out)).toMatchObject({ ok: true, kind: 'funding', summary: signs[0]!.summary.replace(/^The funding \(digest 0x[0-9a-f]{64}\): /, '') });
    const wrongBuyer = await node([here('./pay-from-wallet.ts'), 'check', signs[0]!.sign, termsFile, pay.address, '--sim']);
    expect(wrongBuyer.code).toBe(3);
    const funded = await node([here('./pay-from-wallet.ts'), 'fund', dir, shown.commitmentId, await pay.sign(signs[0]!.sign), await pay.sign(signs[1]!.sign)]);
    expect(funded.code, funded.err).toBe(0);
    expect(JSON.parse(funded.out)).toMatchObject({ funded: shown.commitmentId, paid: { token: 'tUSD', amount: TOTAL }, from: pay.address });
    expect(funded.err.trimEnd().split('\n').at(-1)).toBe(`Funded. Follow the deal with: node examples/buy-with-signer.ts resume ${dir}`);
    const done = await node([here('./buy-with-signer.ts'), 'resume', dir]);
    expect(done.code, done.err).toBe(0);
    expect(JSON.parse(done.out)).toMatchObject({ outcome: 'Released', work: CSV });
    expect(await balance(pay.address)).toBe('0');
  }, 90_000);

  it('red team M-1: a file replaced on disk after the signer wrote it is named, and its signature funds nothing; the holder\'s check refuses it first', async () => {
    const pay = wallet(generatePrivateKey());
    const { signer, id } = await readyToFund(pay);
    const other = await readyToFund(pay);
    const [funding, fee] = await signer.fundingFiles(id);
    const [otherFunding] = await other.signer.fundingFiles(other.id);
    expect(funding!.check).toMatch(new RegExp(`^node \\S*pay-from-wallet\\.ts check \\S+\\.funding\\.typed\\.json \\S+\\.terms\\.json ${signer.address} --sim$`));
    writeFileSync(funding!.path, readFileSync(otherFunding!.path));
    const terms = JSON.parse(readFileSync(join(signer.store, `${signer.address}.terms.json`), 'utf8'));
    expect(() => checkPaymentFile(JSON.parse(readFileSync(funding!.path, 'utf8')), terms, { kind: 'funding', domain: SIMCHAIN_DOMAIN, buyer: signer.address })).toThrow(/^refusing to sign: the message is for deal /);
    const e = await refusal(signer.agreeAndFund(id, { funding: await pay.sign(funding!.path), operatorFee: await pay.sign(fee!.path) }));
    expect(e!.message).toMatch(new RegExp(`^refusing to sign: ${funding!.path.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')} is not the file the signer wrote: it now hashes to 0x[0-9a-f]{64}, not ${funding!.digest}`));
    expect(await stateOf(id)).toBe('AcceptedByAdjudicator');
    expect(await stateOf(other.id)).toBe('AcceptedByAdjudicator');
  }, 60_000);

  it('red team L-6: a signature with v of 0 or 1 is sent as 27 or 28, the form the token on a chain takes', async () => {
    const pay = wallet(generatePrivateKey());
    const { signer, id } = await readyToFund(pay);
    const [funding, fee] = await signer.fundingFiles(id);
    const v01 = (sig: string) => `${sig.slice(0, 130)}${(parseInt(sig.slice(130), 16) - 27).toString(16).padStart(2, '0')}`;
    const sent: string[] = [];
    const watch = (url: string) => url.endsWith('/agree');
    const real = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      if (watch(String(input instanceof Request ? input.url : input)) && typeof init?.body === 'string') sent.push(init.body);
      return real(input, init);
    };
    try {
      await signer.agreeAndFund(id, { funding: v01(await pay.sign(funding!.path)), operatorFee: v01(await pay.sign(fee!.path)) });
    } finally {
      globalThis.fetch = real;
    }
    const body = JSON.parse(sent[0]!);
    for (const sig of [body.fund.signature, body.operatorFee.signature]) expect(['1b', '1c']).toContain(sig.slice(130));
    for (let i = 0; i < 50 && (await stateOf(id)) !== 'Held'; i++) await new Promise((r) => setTimeout(r, 100));
    expect(await stateOf(id)).toBe('Held');
  }, 60_000);

  it('red team L-3: once the offer has expired, the signer writes no files, and the sentence names the offer\'s expiry', async () => {
    const pay = wallet(generatePrivateKey());
    const { signer, id } = await readyToFund(pay);
    const [funding] = await signer.fundingFiles(id);
    const expires = JSON.parse(readFileSync(join(signer.store, `${signer.address}.terms.json`), 'utf8')).timing.offerExpiresAt;
    expect(funding!.summary).toContain(`Sign before the offer expires at ${expires}: after that nothing can fund it.`);
    aheadMs += Date.parse(expires) - Date.now() + 5_000;
    try {
      await new Promise((r) => setTimeout(r, 300));
      await expect(signer.fundingFiles(id)).rejects.toThrow(new RegExp(`^the offer ${id} expired at ${expires}: nothing can fund it now, so no files are written$`));
    } finally {
      aheadMs = 0;
    }
  }, 60_000);

  it('a rejected delivery refunds the price to the payment address, and the signing key holds nothing', async () => {
    const pay = wallet(generatePrivateKey());
    const { signer, id } = await readyToFund(pay, { work: 'customer_id,email\n1,ada@example.com\n' });
    const signingBefore = '0';
    expect(await balance(signer.address)).toBe(signingBefore);
    const [funding, fee] = await signer.fundingFiles(id);
    await signer.agreeAndFund(id, { funding: await pay.sign(funding!.path), operatorFee: await pay.sign(fee!.path) });
    const done = await signer.openDelivery(id, { timeoutMs: 30_000, pollMs: 200 });
    expect(done.outcome).toBe('Refunded');
    expect(await balance(pay.address)).toBe(PRICE.amount);
    expect(await balance(signer.address)).toBe(signingBefore);
    expect((await signer.record()).row).toMatchObject({ refundedTo: pay.address, paidTo: null });
  }, 60_000);
});

describe('a wallet outside the signer pays, on operators whose fee is 0 (the first pilots, T-389)', () => {
  it('the signer writes the funding file only and asks for no operator-fee signature; the payment address pays the price plus the adjudication fee', async () => {
    const zero = await serveTwoOrigins(await PublicWorld.open({ storage: new MemoryStorage(), env: { OPERATOR_FEE_BPS: '0', OPERATOR_FEE_MIN: '0' }, faucetPerClient: 100 }), { tickMs: 100 });
    const free = await serveSeller(zero.urls);
    try {
      const pay = wallet(generatePrivateKey());
      const hold = '26000000';
      const signer = await makeKeys(store(), { operators: zero.urls, paymentAddress: pay.address, log: () => {} });
      const quote = await signer.quote(free.quoteUrl, 'rows');
      const offer = await signer.readOffer(quote.commitmentId);
      expect(offer.fees.operator).toEqual({ token: 'tUSD', amount: '0' });
      expect(offer.fees.total).toEqual({ token: 'tUSD', amount: hold });
      await signer.checkOffer(quote.commitmentId, offer);
      await signer.testFunds(hold);
      const files = await signer.fundingFiles(quote.commitmentId);
      expect(files.map((f) => f.name)).toEqual(['funding']);
      expect(files[0]!.check).not.toContain('--fee');
      expect(readdirSync(signer.store).some((f) => f.endsWith('.operator-fee.typed.json'))).toBe(false);
      await expect(signer.agreeAndFund(quote.commitmentId, { funding: await pay.sign(files[0]!.path), operatorFee: '0x' + '11'.repeat(65) })).rejects.toThrow(/there is no operator-fee message/);
      const paid = await signer.agreeAndFund(quote.commitmentId, { funding: await pay.sign(files[0]!.path) });
      expect(paid).toMatchObject({ total: { token: 'tUSD', amount: hold }, hold: { token: 'tUSD', amount: hold }, operatorFee: { token: 'tUSD', amount: '0' } });
      const payBalance = async () => ((await (await fetch(`${zero.urls[1]}/v1/balances/${pay.address}`)).json()) as { amount: string }).amount;
      expect(await payBalance()).toBe('0');
      const done = await signer.openDelivery(quote.commitmentId, { timeoutMs: 30_000, pollMs: 200 });
      expect(done).toMatchObject({ outcome: 'Released', work: CSV });
      expect(done.receipt).toMatchObject({ outcome: 'Released', paid: { token: 'tUSD', amount: hold } });
      const record = await signer.record();
      expect(record.row).toMatchObject({ operatorFee: { token: 'tUSD', amount: '0' }, paidTo: free.address });
      expect(record.checks.filter((c) => c.ok === false)).toEqual([]);
      expect(record.checks.find((c) => c.check === 'operator fee')?.ok).toBe(true);
    } finally {
      await free.close();
      await zero.close();
    }
  }, 60_000);
});

describe('a copy of an offer signed by another key (D101)', () => {
  let copier: Agent, adjudicators: J, clubId: string;
  beforeAll(async () => {
    copier = new Agent(demo.urls, generatePrivateKey(), nacl.randomBytes(32));
    await copier.call('POST', '/v1/faucet', { address: copier.address });
    const found = await copier.trusted('/.well-known/holdback.json', (x) => ({ clubId: x.demo.clubId, adjudicators: x.demo.adjudicators }));
    const role = (r: string): string => found.adjudicators.find((a: J) => a.role === r).address;
    adjudicators = { primary: role('primary'), fallback: role('fallback'), appeal: role('appeal') };
    clubId = found.clubId;
  });
  const copyFor = async (buyer: { address: string; encryptionPublicKey: string }) =>
    (await copier.offerDirect({ template: 'checks-only', clubId, seller: copier.address, sellerPayoutAddress: copier.address, buyer, adjudicators, price: PRICE, deliverable: DELIVERABLE, checks: CHECKS, timing: TIMING })).id;

  it('readOffer refuses the copy, naming seller, for a buyer that named the seller; the real offer still passes checkOffer', async () => {
    seller.set({});
    const signer = await makeKeys(store(), { operators: demo.urls, seller: seller.address.toUpperCase().replace('0X', '0x'), log: () => {} });
    expect(signer.expectedSeller).toBe(seller.address);
    const quote = await signer.quote(seller.quoteUrl, 'rows');
    const copy = await copyFor({ address: signer.address, encryptionPublicKey: signer.encryptionPublicKey });
    const e = await refusal(signer.readOffer(copy));
    expect(e).toBeInstanceOf(Refusal);
    expect(e!.message).toBe(`refusing to sign: seller is "${copier.address}", not the expected "${seller.address}": another key signed this offer. The address you expect is the one the seller gave you by its own channel; an offer signed by any other key is a copy`);
    const offer = await signer.readOffer(quote.commitmentId);
    await expect(signer.checkOffer(quote.commitmentId, offer)).resolves.toMatchObject({ seller: seller.address });
  }, 60_000);

  it('an offer the buyer did not ask for: refused without a named seller, refused when another key signed it, and passes when its signer is the one named', async () => {
    const open = await makeKeys(store(), { operators: demo.urls, log: () => {} });
    const found = await copyFor({ address: open.address, encryptionPublicKey: open.encryptionPublicKey });
    const offer = await open.readOffer(found);
    const e = await refusal(open.checkOffer(found, offer));
    expect(e).toBeInstanceOf(Refusal);
    expect(e!.message).toMatch(new RegExp(`^refusing to sign: seller: this key did not ask for ${found} with quote, so nothing shows that ${copier.address} is the seller you mean`));
    const pinned = await makeKeys(store(), { operators: demo.urls, seller: seller.address, log: () => {} });
    const copy = await copyFor({ address: pinned.address, encryptionPublicKey: pinned.encryptionPublicKey });
    expect((await refusal(pinned.readOffer(copy)))!.message).toMatch(/^refusing to sign: seller is /);
    const right = await makeKeys(store(), { operators: demo.urls, seller: copier.address, log: () => {} });
    const id = await copyFor({ address: right.address, encryptionPublicKey: right.encryptionPublicKey });
    await expect(right.checkOffer(id, await right.readOffer(id))).resolves.toMatchObject({ seller: copier.address });
  }, 60_000);

  it('the named seller is saved in the key file and read again by loadKeys; an approval naming another seller is refused', async () => {
    seller.set({});
    const dir = store();
    const signer = await makeKeys(dir, { operators: demo.urls, seller: seller.address, log: () => {} });
    expect(JSON.parse(readFileSync(join(dir, `${signer.address}.json`), 'utf8')).seller).toBe(seller.address);
    const quote = await signer.quote(seller.quoteUrl, 'rows');
    const offer = await signer.readOffer(quote.commitmentId);
    const again = await loadKeys(dir, quote.commitmentId, { operators: demo.urls, log: () => {} });
    expect(again.expectedSeller).toBe(seller.address);
    const e = await refusal(again.checkOffer(quote.commitmentId, { ...offer, seller: copier.address }));
    expect(e!.message).toBe(`refusing to sign: seller is "${seller.address}", not the approved "${copier.address}"`);
    await expect(makeKeys(store(), { seller: 'seller.example' })).rejects.toThrow(/seller must be the seller's address/);
  }, 60_000);

  it('quote takes https, or http on this machine only: the quote URL\'s origin stands for the seller when none is named', async () => {
    const signer = await makeKeys(store(), { operators: demo.urls, log: () => {} });
    await expect(signer.quote('http://seller.example/quote', 'rows')).rejects.toThrow('the quote URL must be https (or http on this machine), not http://seller.example');
  });

  it('sellerOf reads CROW_SELLER and the terms file, the same address if both', () => {
    const a = fresh(), b = fresh();
    expect(sellerOf(undefined, undefined)).toBeUndefined();
    expect(sellerOf(a.toUpperCase().replace('0X', '0x'), undefined)).toBe(a);
    expect(sellerOf(undefined, a)).toBe(a);
    expect(sellerOf(a, a)).toBe(a);
    expect(() => sellerOf(a, b)).toThrow(`CROW_SELLER is ${a} and the terms file's seller is ${b}: name one seller`);
    expect(() => sellerOf('0x12', undefined)).toThrow(/CROW_SELLER is not an address/);
    expect(() => sellerOf(undefined, 42)).toThrow(/the terms file's seller is not an address/);
  });
});

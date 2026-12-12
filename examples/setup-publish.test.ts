import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { commitmentId, fillView, standingOfferView, templateFrom, templateHash, type Address, type CommitmentTerms, type Hex32 } from '@holdback/core';
import Ajv2020 from 'ajv/dist/2020.js';
import { createPublicClient, createWalletClient, http, toFunctionSelector, type Hex } from 'viem';
import { generatePrivateKey, mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ANVIL_SKIP, anvilReady, anvilWorld, root, type AnvilWorld } from './e2e-world.ts';
import { entryOf as cardEntryOf, exampleOf, EXAMPLE_BUYER, revocationOf, sellerAddressOf, ZERO_SALT } from './setup-publish.ts';
import type { StandingRecord } from './setup-seller.ts';
import { checkEntry, entryOf, sellerAddressOf as takeSellerAddressOf } from './take.ts';
import { pinOf } from './verify.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const A = (n: string) => `0x${n.repeat(40)}` as Address;
const example = JSON.parse(readFileSync(join(root, 'spec/examples/commitment.example.json'), 'utf8'));
const { id: _id, signatures: _s, adjudicatorAcceptance: _a, ...exampleTerms } = example; // eslint-disable-line @typescript-eslint/no-unused-vars

describe('setup-publish.ts: what publish builds (T-552)', () => {
  it('computes the seller contract address take.mjs computes from the same key and salt', () => {
    for (let i = 0; i < 5; i++) {
      const key = privateKeyToAccount(generatePrivateKey()).address.toLowerCase() as Address;
      expect(sellerAddressOf(key)).toBe(takeSellerAddressOf(key, ZERO_SALT));
    }
  });

  it('shows the template filled by a placeholder buyer, its dates counted from the take, and writes an entry the card schema and take.mjs read', async () => {
    const key = privateKeyToAccount(generatePrivateKey());
    const seller = sellerAddressOf(key.address.toLowerCase() as Address);
    const terms = { ...exampleTerms, seller, price: { ...example.price, token: A('a') }, adjudication: { ...example.adjudication, fee: { ...example.adjudication.fee, token: A('a') } }, settlement: { mode: 'guaranteed_on_decision', token: A('a'), release: 'on_decision_and_key' } } as CommitmentTerms;
    const template = templateFrom(terms, { rules: A('7'), expiresAt: '2027-01-01T00:00:00Z', offerId: 'csv-1' });
    const shown = exampleOf(template, seller, '2026-12-01T00:00:00Z');
    expect(shown.terms).toMatchObject({ seller, buyer: EXAMPLE_BUYER, disclosure: { level: 'public' }, createdAt: '2026-12-01T00:00:00Z', price: template.terms.price, sellerPayoutAddress: template.terms.sellerPayoutAddress });
    expect(Date.parse(shown.terms.timing.deliverBy) - Date.parse(shown.terms.createdAt)).toBe(template.terms.timing.deliverBy * 1000);
    expect(shown.id).toBe(commitmentId(shown.terms));
    const { templateDigest } = await import('@holdback/core');
    const record: StandingRecord = { offerId: 'csv-1', chainId: 31337, seller, key: key.address.toLowerCase() as Address, salt: ZERO_SALT, template, signature: await key.sign({ hash: templateDigest(template, seller, 31337) }), publishedAt: '2026-12-01T00:00:00Z' };
    const card = JSON.parse(JSON.stringify({ type: 'crow-agent', name: 'seller', seller, testTokensOnly: true, offers: [{ id: 'csv-1', description: 'One CSV file.', standing: cardEntryOf(record) }] }));
    const ajv = new (Ajv2020 as unknown as typeof Ajv2020.default)({ strict: true, allErrors: true });
    const valid = ajv.compile(JSON.parse(readFileSync(join(root, 'site/card.schema.json'), 'utf8')));
    expect(valid(card), JSON.stringify(valid.errors)).toBe(true);
    const pin = pinOf({ chainId: 31337, fromBlock: 0, token: { address: A('a'), name: 'Test USDC', version: '2', symbol: 'tUSDC', decimals: 6 }, escrow: A('8'), erc3009Collector: A('9'), multicall: A('c'), rules: A('7'), beacon: A('d'), expiryMarginSec: 86_400 } as J);
    await checkEntry(entryOf(card, 'csv-1'), pin);
    const rev = await revocationOf(generatePrivateKey(), record);
    expect(rev).toMatchObject({ templateHash: templateHash(template), to: seller });
    expect(rev.data.slice(0, 10)).toBe(toFunctionSelector('revoke(bytes32,bytes)'));
  });
});

const ANVIL_MNEMONIC = 'test test test test test test test test test test test junk';
const CSV = 'id,email\n1,ada@example.com\n2,alan@example.com\n';
const TEMPLATE = { deliverable: { kind: 'dataset', description: 'Two customers as CSV, one row per customer.', format: 'text/csv' }, price: '5000000', checks: [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: ['id', 'email'] }, { id: 'rows', type: 'row_count_range', required: true, min: 2, max: 10 }], deliverWithinSec: 3600 };
const lines = (out: string): J[] => out.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
const node = (file: string, args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; out: string; err: string }> =>
  new Promise((resolve) => {
    const p = spawn(process.execPath, [join(root, file), ...args], { env: { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '', ...env } });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => resolve({ code, out, err }));
  });

describe.skipIf(!anvilReady)(`publish on anvil: from no ETH to a first take that deploys and settles (T-552)${ANVIL_SKIP}`, () => {
  let a: AnvilWorld, dir: string, server: Server, base: string, takeEnv: Record<string, string>, world: string[];
  const chain = () => createPublicClient({ chain: { ...foundry, id: a.deployment.chainId }, transport: http(a.rpcUrl) });
  const setup = (args: string[], folder: string) => node('site/setup.mjs', [...args, '--folder', folder, '--test-world', '--operators', a.urls.join(','), ...(['publish', 'deliver'].includes(args[0]!) ? ['--deployment', join(dir, 'deployment.json')] : [])]);
  const take = (args: string[]) => node('site/take.mjs', args, takeEnv);
  const publishApproved = async (folder: string, args: string[]) => {
    const quiet = world.length;
    const shown = await setup(['publish', ...args], folder);
    expect(shown.code, shown.out + shown.err).toBe(3);
    expect(world.slice(quiet), 'nothing is sent before the yes').toEqual([]);
    const approve = String(lines(shown.out).at(-1).approve);
    expect(approve).toMatch(/--expect 0x[0-9a-f]{64}/);
    return { shown: lines(shown.out).at(-1), done: await setup(['publish', ...approve.split(' ')], folder) };
  };
  const make = async (name: string, file: boolean) => {
    const folder = join(dir, name);
    writeFileSync(join(dir, `${name}.template.json`), JSON.stringify(TEMPLATE));
    if (file) writeFileSync(join(dir, `${name}.csv`), CSV);
    const made = await setup(['seller', '--template', join(dir, `${name}.template.json`), ...(file ? ['--file', join(dir, `${name}.csv`)] : []), '--payout', 'this-key', '--card', join(dir, `${name}-card`), '--name', name], folder);
    expect(made.code, made.out + made.err).toBe(0);
    return folder;
  };

  beforeAll(async () => {
    const { setupBundle, takeBundle } = await import(join(root, 'site/build.mjs'));
    expect(readFileSync(join(root, 'site/setup.mjs'), 'utf8') === (await setupBundle()), 'site/setup.mjs is stale: run node site/build.mjs').toBe(true);
    expect(readFileSync(join(root, 'site/take.mjs'), 'utf8') === (await takeBundle()), 'site/take.mjs is stale: run node site/build.mjs').toBe(true);
    a = await anvilWorld();
    world = a.requests;
    dir = mkdtempSync(join(tmpdir(), 'publish-'));
    writeFileSync(join(dir, 'deployment.json'), JSON.stringify(a.deployment));
    takeEnv = { HOLDBACK_OPERATORS: a.urls.join(','), HOLDBACK_DEPLOYMENT: JSON.stringify(a.deployment) };
    server = createServer((req, res) => {
      const name = String(req.url).replace(/^\/+/, '').replace(/[^a-z0-9-]/g, '');
      const file = join(dir, `${name}-card`, 'agent.json');
      if (!existsSync(file)) return (res.writeHead(404), res.end());
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<html><body><script type="application/json" id="crow-agent">${readFileSync(file, 'utf8')}</script></body></html>`);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 180_000);
  afterAll(async () => {
    server?.close();
    await a?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('done-when: from no ETH a seller publishes a template and a card entry; a first take through take.mjs deploys the contract and settles; the example equals termsOf; a revocation any account sends ends the template', async () => {
    const folder = await make('fixed', true);
    const state = () => JSON.parse(readFileSync(join(folder, 'crow.json'), 'utf8'));
    const key = state().address as Address;
    const seller = sellerAddressOf(key);

    const before = world.length;
    const preview = await setup(['publish', '--preview'], folder);
    expect(preview.code, preview.out + preview.err).toBe(0);
    expect(lines(preview.out).at(-1)).toMatchObject({ step: 'preview', seller, key, example: { seller, buyer: EXAMPLE_BUYER } });
    expect(world.slice(before)).toEqual([]);
    expect(existsSync(join(folder, 'first-deal.started')), 'the preview writes no marker').toBe(false);

    const wrong = await setup(['publish', '--offer-id', 'customers-2', '--expect', `0x${'00'.repeat(32)}`], folder);
    expect(wrong.code, wrong.out).toBe(1);
    expect(lines(wrong.out).at(-1).detail).toMatch(/not the one shown/);
    expect(world.slice(before)).toEqual([]);
    const { shown: approval, done: published } = await publishApproved(folder, ['--offer-id', 'customers-2']);
    expect(published.code, published.out + published.err).toBe(0);
    const out = lines(published.out);
    expect(world.slice(before).map((r) => r.replace(/\?.*$/, ''))).toEqual(['POST /v1/ciphertext', 'POST /v1/faucet']);
    expect(JSON.parse(readFileSync(join(folder, 'first-deal.started'), 'utf8'))).toMatchObject({ step: 'marker', by: 'publish' });
    expect(lines(published.err).find((l) => l.step === 'marker')).toBeDefined();
    const shown = out.find((l) => l.step === 'template');
    expect(shown).toMatchObject({ ok: true, offerId: 'customers-2', seller, key, delivery: { plaintextMime: 'text/csv' } });
    expect({ ...shown.example, createdAt: 0, timing: 0, nonce: 0 }).toEqual({ ...approval.example, createdAt: 0, timing: 0, nonce: 0 });
    expect(out.at(-1)).toMatchObject({ step: 'publish', ok: true, seller, offerId: 'customers-2', kept: false });
    expect(await chain().getCode({ address: seller }), 'publish deploys nothing').toBeUndefined();
    for (const addr of [key, sellerAddressOf(key)]) expect(await chain().getBalance({ address: addr })).toBe(0n);
    const again = await setup(['publish', '--offer-id', 'customers-2'], folder);
    expect(lines(again.out).at(-1), again.out).toMatchObject({ step: 'publish', ok: true, kept: true, templateHash: shown.templateHash });
    expect(state().standing).toHaveLength(1);
    const quiet = world.length;
    const previewed = await setup(['publish', '--preview', '--offer-id', 'customers-2'], folder);
    expect(lines(previewed.out).at(-1), previewed.out).toMatchObject({ step: 'preview', kept: shown.templateHash });
    expect(world.slice(quiet)).toEqual([]);

    const cardUrl = `${base}/fixed`;
    const offer = await take([cardUrl, 'customers-2', join(dir, 'buyer-1'), '100000000']);
    expect(offer.code, offer.err).toBe(3);
    const terms = JSON.parse(offer.out);
    expect(terms).toMatchObject({ seller, offerId: 'customers-2', price: { amount: TEMPLATE.price }, sellerPayoutAddress: key, deliverable: TEMPLATE.deliverable });
    const done = await take(['approve', join(dir, 'buyer-1'), terms.commitmentId, '100000000']);
    expect(done.code, done.err).toBe(0);
    const result = JSON.parse(done.out.trim().split('\n').at(-1)!);
    expect(result).toMatchObject({ commitmentId: terms.commitmentId, outcome: 'Released' });
    expect(readFileSync(result.file, 'utf8')).toBe(CSV);
    expect(await chain().getCode({ address: seller })).not.toBeUndefined();
    expect(await chain().getBalance({ address: key })).toBe(0n);

    const abi = JSON.parse(readFileSync(join(root, 'contracts/out/HoldbackStandingSeller.sol/HoldbackStandingSeller.json'), 'utf8')).abi;
    const read = <T>(functionName: string, args: unknown[]) => chain().readContract({ address: seller, abi, functionName, args }) as Promise<T>;
    const record: StandingRecord = state().standing[0];
    const fill = exampleOf(record.template, seller, shown.example.createdAt).fill;
    const onChain: J = await read('termsOf', [standingOfferView(record.template), fillView(fill)]);
    expect(await read<Hex32>('commitmentId', [onChain])).toBe(shown.exampleId);
    expect(commitmentId(shown.example)).toBe(shown.exampleId);
    expect([String(onChain.seller).toLowerCase(), String(onChain.buyer).toLowerCase(), String(onChain.sellerPayoutAddress).toLowerCase()]).toEqual([seller, EXAMPLE_BUYER, key]);

    const { done: replaced } = await publishApproved(folder, ['--replace', '--offer-id', 'customers-2']);
    expect(replaced.code, replaced.out + replaced.err).toBe(0);
    expect(lines(replaced.out).find((l) => l.step === 'revoke')).toMatchObject({ ok: true, templateHash: shown.templateHash });
    const listed = JSON.parse(readFileSync(join(dir, 'fixed-card', 'agent.json'), 'utf8')).offers.filter((o: J) => o.id === 'customers-2');
    expect(listed).toHaveLength(1);
    expect(templateHash(listed[0].standing.template)).not.toBe(shown.templateHash);
    const retaken = await take([cardUrl, 'customers-2', join(dir, 'buyer-3'), '100000000']);
    expect(retaken.code, retaken.err).toBe(3);

    const revoked = await setup(['publish', '--revoke', '--offer-id', 'customers-2'], folder);
    expect(revoked.code, revoked.out).toBe(0);
    const rev = lines(revoked.out).find((l) => l.step === 'revoke');
    expect(rev).toMatchObject({ to: seller, templateHash: templateHash(record.template) });
    const wallet = createWalletClient({ account: mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: 6 }), chain: { ...foundry, id: a.deployment.chainId }, transport: http(a.rpcUrl) });
    const hash = await wallet.sendTransaction({ to: rev.to as Address, data: rev.data as Hex });
    expect((await chain().waitForTransactionReceipt({ hash })).status).toBe('success');
    expect(await read<boolean>('revoked', [rev.templateHash])).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, 'fixed-card', 'agent.json'), 'utf8')).offers.some((o: J) => o.id === 'customers-2')).toBe(false);
  }, 600_000);

  it('work done after funding: deliver finds the take of the folder\'s contract, holds it until the work is there, and delivers it signed for the contract', async () => {
    const folder = await make('work', false);
    const key = JSON.parse(readFileSync(join(folder, 'crow.json'), 'utf8')).address as Address;
    const seller = sellerAddressOf(key);
    const { done: published } = await publishApproved(folder, ['--offer-id', 'work-1']);
    expect(published.code, published.out + published.err).toBe(0);
    expect(lines(published.out).find((l) => l.step === 'template')).toMatchObject({ delivery: 'work done after funding: deliver delivers each take' });

    const store = join(dir, 'buyer-2');
    const offer = await take([`${base}/work`, 'work-1', store, '100000000']);
    expect(offer.code, offer.err).toBe(3);
    const id = JSON.parse(offer.out).commitmentId as Hex32;
    const funded = await take(['approve', store, id, '100000000', '--stop-after-funding']);
    expect(funded.code, funded.err).toBe(0);
    expect(await chain().getCode({ address: seller })).not.toBeUndefined();

    const due = await setup(['deliver'], folder);
    expect(due.code, due.out + due.err).toBe(4);
    const line = lines(due.out).find((l) => l.commitmentId === id);
    expect(line).toMatchObject({ take: true, seller, due: true, state: 'Held' });
    mkdirSync(dirname(line.workPath), { recursive: true });
    writeFileSync(line.workPath, CSV);
    const delivered = await setup(['deliver'], folder);
    expect(delivered.code, delivered.out + delivered.err).toBe(0);
    expect(lines(delivered.out).at(-1)).toMatchObject({ step: 'deliver', ok: true, delivered: [id] });
    const twice = await setup(['deliver'], folder);
    expect(lines(twice.out).at(-1), twice.out).toMatchObject({ step: 'deliver', delivered: [] });

    const resumed = await take(['resume', store, id]);
    expect(resumed.code, resumed.err).toBe(0);
    const result = JSON.parse(resumed.out.trim().split('\n').at(-1)!);
    expect(result).toMatchObject({ commitmentId: id, outcome: 'Released' });
    expect(readFileSync(result.file, 'utf8')).toBe(CSV);
    expect(await chain().getBalance({ address: key })).toBe(0n);
  }, 600_000);

  it('an approve that differs from the one shown names the missing or changed flag and prints the command that works; the operators and the folder are blamed only when they differ (T-621)', async () => {
    const folder = await make('mismatch', false);
    const state = () => JSON.parse(readFileSync(join(folder, 'crow.json'), 'utf8'));
    const shown = await setup(['publish', '--offer-id', 'miss-1'], folder);
    expect(shown.code, shown.out + shown.err).toBe(3);
    const { approve, expiresAt } = lines(shown.out).at(-1);
    const expect_ = / --expect (0x[0-9a-f]{64})/.exec(String(approve))![1]!;
    const quiet = world.length;
    const refused = async (args: string[]) => {
      const r = await setup(['publish', ...args], folder);
      expect(r.code, r.out + r.err).toBe(1);
      expect(world.slice(quiet), 'a refused approve sends nothing').toEqual([]);
      return lines(r.out).at(-1) as J;
    };
    const blamed = /operators' answers or this folder changed/;
    await new Promise((r) => setTimeout(r, 1_100));

    const noExpires = await refused(['--offer-id', 'miss-1', '--expect', expect_]);
    expect(noExpires.detail).toMatch(/not the one shown/);
    expect(noExpires.detail).toContain(`--expires is missing: the preview printed --expires ${expiresAt}`);
    expect(noExpires.detail).not.toMatch(blamed);
    expect(noExpires.run).toMatch(/^node .*setup\.mjs/);
    expect(noExpires.run).toContain(` --folder ${folder} `);
    expect(noExpires.run).toContain(`--offer-id miss-1 --expires ${expiresAt} --expect ${expect_}`);
    expect(noExpires.detail).toMatch(/only on the person's yes/);

    const otherExpires = await refused(['--offer-id', 'miss-1', '--expires', '2099-01-01T00:00:00Z', '--expect', expect_]);
    expect(otherExpires.detail).toContain(`--expires is 2099-01-01T00:00:00Z, and the preview printed --expires ${expiresAt}`);
    expect(otherExpires.run).toBe(noExpires.run);

    const noOfferId = await refused(['--expires', expiresAt, '--expect', expect_]);
    expect(noOfferId.detail).toContain('--offer-id is missing: the preview printed --offer-id miss-1');
    expect(noOfferId.detail).not.toContain('--expires is');
    expect(noOfferId.run).toBe(noExpires.run);

    const unknown = await refused(['--offer-id', 'miss-1', '--expect', `0x${'00'.repeat(32)}`]);
    expect(unknown.detail).toMatch(/not the one shown/);
    expect(unknown.detail).toMatch(/no preview in this folder printed that --expect/);
    expect(unknown.detail).toContain('--expires is missing');
    expect(unknown.run).toMatch(/setup\.mjs publish .*--offer-id miss-1$/);

    const kept = join(folder, 'publish-shown.json');
    const printed = readFileSync(kept, 'utf8');
    writeFileSync(kept, JSON.stringify([{ hash: `0x${'11'.repeat(32)}`, offerId: 'miss-1', expiresAt: '2020-01-01T00:00:00Z', replace: false }, { hash: `0x${'22'.repeat(32)}`, expiresAt, replace: false }]));
    const expired = await refused(['--offer-id', 'miss-1', '--expect', `0x${'11'.repeat(32)}`]);
    expect(expired.detail).toContain('the printed --expires 2020-01-01T00:00:00Z has passed');
    expect(expired.detail).not.toMatch(blamed);
    expect(expired.run).not.toContain('--expect');
    const unread = await refused(['--offer-id', 'miss-1', '--expect', `0x${'22'.repeat(32)}`]);
    expect(unread.detail).toMatch(/no preview in this folder printed that --expect/);
    expect(`${unread.detail} ${unread.run}`).not.toContain('undefined');
    writeFileSync(kept, printed);

    const file = join(folder, 'template.json');
    const was = readFileSync(file, 'utf8');
    writeFileSync(file, was.replace('Two customers as CSV', 'Two customers, as a CSV file'));
    const changed = await refused(String(approve).split(' '));
    expect(changed.detail).toMatch(blamed);
    expect(changed.run).not.toContain('--expect');
    const both = await refused(['--offer-id', 'miss-1', '--expect', expect_]);
    expect(both.detail).toContain('--expires is missing');
    expect(both.detail).toMatch(blamed);
    expect(both.run).not.toContain('--expect');
    writeFileSync(file, was);
    expect(state().standing ?? []).toHaveLength(0);

    const ran = await new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const p = spawn('/bin/sh', ['-c', noExpires.run], { cwd: root, env: { PATH: `${dirname(process.execPath)}:${process.env['PATH'] ?? ''}`, HOME: process.env['HOME'] ?? '' } });
      let out = '', err = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (err += d));
      p.on('close', (code) => resolve({ code, out, err }));
    });
    expect(ran.code, ran.out + ran.err).toBe(0);
    expect(lines(ran.out).at(-1)).toMatchObject({ step: 'publish', ok: true, offerId: 'miss-1', kept: false, expiresAt });

    writeFileSync(file, was.replace('Two customers as CSV', 'Two customers, as a CSV file'));
    const again = await setup(['publish', '--replace', '--offer-id', 'miss-1'], folder);
    expect(again.code, again.out + again.err).toBe(3);
    const replace = lines(again.out).at(-1);
    const sentBefore = world.length;
    const dropped = await setup(['publish', ...String(replace.approve).replace(' --replace', '').split(' ')], folder);
    expect(dropped.code, dropped.out + dropped.err).toBe(1);
    expect(lines(dropped.out).at(-1).detail).toContain('--replace is missing');
    expect(lines(dropped.out).at(-1).run).toMatch(/--expect 0x[0-9a-f]{64} --replace$/);
    expect(world.slice(sentBefore)).toEqual([]);
    expect(state().standing).toHaveLength(1);
  }, 300_000);

  it('attack.revoke-before-deployment-noop: a revocation before any take prints the deployment first, and the two end the template', async () => {
    const folder = await make('early', false);
    const key = JSON.parse(readFileSync(join(folder, 'crow.json'), 'utf8')).address as Address;
    const seller = sellerAddressOf(key);
    expect((await publishApproved(folder, ['--offer-id', 'early-1'])).done.code).toBe(0);
    const revoked = await setup(['publish', '--revoke', '--offer-id', 'early-1'], folder);
    expect(revoked.code, revoked.out).toBe(0);
    const [deploy, rev] = [lines(revoked.out).find((l) => l.step === 'deploy'), lines(revoked.out).find((l) => l.step === 'revoke')];
    expect(deploy).toMatchObject({ ok: true, seller });
    expect(await chain().getCode({ address: seller })).toBeUndefined();
    const wallet = createWalletClient({ account: mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: 7 }), chain: { ...foundry, id: a.deployment.chainId }, transport: http(a.rpcUrl) });
    const deployed = await wallet.sendTransaction({ to: deploy.to as Address, data: deploy.data as Hex, gas: 3_000_000n });
    expect((await chain().waitForTransactionReceipt({ hash: deployed })).status).toBe('success');
    expect(await chain().getCode({ address: seller }), 'the deploy line deploys the contract publish named').not.toBeUndefined();
    const sent = await wallet.sendTransaction({ to: rev.to as Address, data: rev.data as Hex });
    expect((await chain().waitForTransactionReceipt({ hash: sent })).status).toBe('success');
    const abi = JSON.parse(readFileSync(join(root, 'contracts/out/HoldbackStandingSeller.sol/HoldbackStandingSeller.json'), 'utf8')).abi;
    expect(await chain().readContract({ address: seller, abi, functionName: 'revoked', args: [rev.templateHash] })).toBe(true);
    const again = await setup(['publish', '--revoke', '--offer-id', 'early-1'], folder);
    expect(lines(again.out).find((l) => l.step === 'revoke')?.data).toBe(rev.data);
  }, 300_000);
});

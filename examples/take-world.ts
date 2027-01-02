import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { seal, wrapKeyForRecipients } from '@holdback/core/crypto';
import { templateDigest, templateFrom, type Address, type Hex32, type StandingOffer } from '@holdback/core';
import { concat, createPublicClient, createWalletClient, encodeAbiParameters, http, type Hex } from 'viem';
import { generatePrivateKey, mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { anvilWorld, root, type AnvilWorld } from './e2e-world.ts';
import { STANDING_SELLER_CREATION_CODE } from './standing-seller-code.ts';
import { DETERMINISTIC_DEPLOYER, sellerAddressOf } from './take.ts';
import { publicOfferTerms } from './verify.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const ZERO: Hex32 = `0x${'00'.repeat(32)}`;
const ANVIL_MNEMONIC = 'test test test test test test test test test test test junk';
export const CSV = 'id,email\n1,ada@example.com\n2,alan@example.com\n';

export const call = async (base: string, method: 'GET' | 'POST', path: string, body?: unknown): Promise<J> => {
  const res = await fetch(`${base}${path}`, { method, headers: { 'content-type': body instanceof Uint8Array ? 'application/octet-stream' : 'application/json', ...(method === 'POST' ? { 'idempotency-key': crypto.randomUUID() } : {}) }, ...(body === undefined ? {} : { body: body instanceof Uint8Array ? body : JSON.stringify(body) }) });
  const out = await res.json();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(out)}`);
  return out;
};

export type StandingWorld = { a: AnvilWorld; env: Record<string, string>; seller: Address; card: J; cardUrl: string; cardJson: string; close(): Promise<void> };

export async function standingWorld(timing?: Record<string, number>): Promise<StandingWorld> {
  const a = await anvilWorld();
  const op = a.urls[0]!;
  const example = JSON.parse(readFileSync(`${root}/spec/examples/commitment.example.json`, 'utf8'));
  const env = { HOLDBACK_OPERATORS: a.urls.join(','), HOLDBACK_DEPLOYMENT: JSON.stringify(a.deployment) };
  const sellerKey = privateKeyToAccount(generatePrivateKey());
  const seller = sellerAddressOf(sellerKey.address.toLowerCase() as Address, ZERO);
  const chainOf = { ...foundry, id: a.deployment.chainId };
  const wallet = createWalletClient({ account: mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: 5 }), chain: chainOf, transport: http(a.rpcUrl) });
  const chain = createPublicClient({ chain: chainOf, transport: http(a.rpcUrl) });
  const initCode = concat([STANDING_SELLER_CREATION_CODE, encodeAbiParameters([{ type: 'address' }], [sellerKey.address])]);
  const hash = await wallet.sendTransaction({ to: DETERMINISTIC_DEPLOYER, data: concat([ZERO, initCode]), gas: 3_000_000n });
  if ((await chain.waitForTransactionReceipt({ hash })).status !== 'success') throw new Error('the seller contract was not deployed');
  if ((await chain.getCode({ address: seller })) === undefined) throw new Error('no code at the address take.ts computes');
  await call(op, 'POST', '/v1/faucet', { address: seller });
  const found = await call(op, 'GET', '/.well-known/holdback.json');
  const role = (r: string) => found.demo.adjudicators.find((x: J) => x.role === r).address.toLowerCase();
  const adjudicators = { primary: role('primary'), fallback: role('fallback'), appeal: role('appeal') };
  const reg = await call(op, 'GET', `/v1/adjudicators/${adjudicators.primary}`);
  const club = await call(op, 'GET', `/v1/clubs/${found.demo.clubId}`);
  const createdAt = new Date(Math.floor(Date.parse(found.settlementTime) / 1000) * 1000).toISOString().replace('.000Z', 'Z');
  const terms = publicOfferTerms(
    { clubId: found.demo.clubId, buyer: { address: `0x${'1'.repeat(40)}`, encryptionPublicKey: example.buyerEncryptionPublicKey }, seller, sellerPayoutAddress: sellerKey.address.toLowerCase(), adjudicators, template: 'checks-only', price: { token: found.demo.token.id.toLowerCase(), amount: '5000000' }, deliverable: { kind: 'dataset', description: 'Two customers, a finished file.', format: 'text/csv' }, checks: [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: ['id', 'email'] }, { id: 'rows', type: 'row_count_range', required: true, min: 2, max: 10 }], timing } as J,
    reg, club.rulebookHash, createdAt, ZERO,
  );
  const sealed = await seal(new TextEncoder().encode(CSV));
  const stored = await call(op, 'POST', '/v1/ciphertext', sealed.ciphertext);
  const keys = await Promise.all(Object.values(adjudicators).map(async (x) => ({ recipient: x as Address, publicKey: (await call(op, 'GET', `/v1/adjudicators/${x}`)).encryptionPublicKey })));
  const delivery = { ciphertext: { uri: stored.uri, sha256: stored.id, bytes: stored.bytes, cipher: 'aes-256-gcm' }, plaintextSha256: sealed.plaintextSha256, plaintextMime: 'text/csv', encryptedKeys: wrapKeyForRecipients(sealed.key, keys), submittedAt: createdAt };
  const template = templateFrom(terms, { rules: a.deployment.rules.toLowerCase(), expiresAt: new Date(Date.parse(createdAt) + 86_400_000).toISOString().replace('.000Z', 'Z'), offerId: 'customers-2', delivery } as J);
  const signature = await sellerKey.sign({ hash: templateDigest(template, seller, a.deployment.chainId) });
  const lost = templateFrom(terms, { rules: a.deployment.rules.toLowerCase(), expiresAt: template.expiresAt, offerId: 'lost-file', delivery: { ...delivery, ciphertext: { ...delivery.ciphertext, uri: `${op}/v1/ciphertext/sha256:${'ab'.repeat(32)}` } } } as J);
  const lostSignature = await sellerKey.sign({ hash: templateDigest(lost, seller, a.deployment.chainId) });
  const standing = (t: StandingOffer, sig: Hex) => ({ chainId: a.deployment.chainId, seller, key: sellerKey.address.toLowerCase(), salt: ZERO, template: t, signature: sig });
  const card = JSON.parse(JSON.stringify({ type: 'crow-agent', name: 'A standing seller', seller, offers: [{ id: 'customers-2', description: 'Two customers as CSV.', standing: standing(template, signature) }, { id: 'lost-file', description: 'A file the store lost.', standing: standing(lost, lostSignature) }] }));
  const server = createServer((req, res) => {
    if (req.url === '/agent.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return void res.end(JSON.stringify(card));
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<html><body><h1>A standing seller</h1><script type="application/json" id="crow-agent">${JSON.stringify(card)}</script></body></html>`);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    a, env, seller, card, cardUrl: `${base}/`, cardJson: `${base}/agent.json`,
    async close() {
      server.closeAllConnections();
      server.close();
      await a.close();
    },
  };
}

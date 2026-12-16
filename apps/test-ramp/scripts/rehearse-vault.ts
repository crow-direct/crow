import { spawn } from 'node:child_process';
import { createHash, createHmac, generateKeyPairSync, sign } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import type { Address, Hex } from 'viem';
import { Agent } from '../../../examples/agent.ts';
import { pinOf, typedOf } from '../../../examples/verify.ts';
import { GAS_HELPER, startWorld } from '../../../vault/client/agents/world.ts';
import { VAULT_ABI } from '../../../vault/client/agents/principal.ts';
import { createApp } from '../src/app.ts';
import { HOME_PAGE } from '../src/home-page.ts';
import { REQUEST_PAGE } from '../src/request-page.ts';
import { shownOrder } from '../src/shown-order.ts';
import { memoryStore } from '../src/store.ts';
import { challengeOf } from '../src/webauthn.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const FORK = process.env['BASE_SEPOLIA_RPC'] ?? 'https://sepolia.base.org';
const PORT = Number(process.env['REHEARSAL_PORT'] ?? '8646');
const RPC = `http://127.0.0.1:${PORT}`;
const USD = 1_000_000n;
const GRACE_SEC = 20;
const WHSEC = 'whsec_rehearsal';
const ORIGIN_HOST = '127.0.0.1';

const folder = mkdtempSync(join(tmpdir(), 'vault-rehearsal-'));
const tool = join(folder, 'vault-buy.mjs');
copyFileSync(new URL('../src/vault-buy.mjs.txt', import.meta.url), tool);

const steps: Array<{ step: string; pass: boolean; seen: string }> = [];
const check = (step: string, pass: boolean, seen: unknown): void => {
  steps.push({ step, pass, seen: typeof seen === 'string' ? seen : JSON.stringify(seen, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)) });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${step}: ${steps.at(-1)!.seen.slice(0, 260)}`);
};
const closers: Array<() => Promise<void> | void> = [() => rmSync(folder, { recursive: true, force: true })];

const realFetch = globalThis.fetch;
const stripe: string[] = [];
const outage = { on: false };
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (outage.on && /\/(accept|settlements)$/.test(url)) throw new Error('the rehearsal stopped the operators from sending payments');
  if (!url.startsWith('https://api.stripe.com/')) return realFetch(input as RequestInfo, init);
  stripe.push(new URL(url).pathname);
  return new Response(JSON.stringify({ id: `re_test_${stripe.length}`, livemode: false }), { status: 200 });
}) as typeof fetch;

function passkey() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    spki: Buffer.from(publicKey.export({ format: 'der', type: 'spki' })).toString('base64url'),
    assert(hash: Hex) {
      const authenticatorData = new Uint8Array([...createHash('sha256').update(ORIGIN_HOST).digest(), 0x05, 0, 0, 0, 1]);
      const clientDataJSON = JSON.stringify({ type: 'webauthn.get', challenge: challengeOf(hash), origin: `http://${ORIGIN_HOST}`, crossOrigin: false });
      const data = new Uint8Array([...authenticatorData, ...createHash('sha256').update(clientDataJSON).digest()]);
      const b64 = (b: Uint8Array | string): string => Buffer.from(b as Uint8Array).toString('base64url');
      return { hash, authenticatorData: b64(authenticatorData), clientDataJSON: b64(clientDataJSON), signature: b64(sign('sha256', data, { key: privateKey, dsaEncoding: 'der' })) };
    },
  };
}

async function serve(handle: (req: Request) => Promise<Response>): Promise<{ origin: string; close(): Promise<void> }> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const r = await handle(new Request(`http://${req.headers.host}${req.url}`, { method: req.method ?? 'GET', headers: req.headers as Record<string, string>, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) })).catch((e: Error) => new Response(JSON.stringify({ detail: e.message }), { status: 500 }));
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise<void>((done) => server.listen(0, ORIGIN_HOST, done));
  return {
    origin: `http://${ORIGIN_HOST}:${(server.address() as AddressInfo).port}`,
    close: () => new Promise((done) => { server.closeAllConnections(); server.close(() => done()); }),
  };
}

const run = (args: string[], env: Record<string, string>, envFile = false): Promise<{ code: number | null; out: string; err: string; json: J }> => new Promise((done) => {
  const child = spawn(process.execPath, [...(envFile ? ['--env-file=buy.env'] : []), tool, ...args], { cwd: folder, env: { PATH: process.env['PATH'] ?? '', HOME: folder, ...env } });
  let out = '', err = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (err += d));
  child.on('close', (code) => {
    const line = out.trim().split('\n').reverse().find((l) => l.startsWith('{'));
    done({ code, out, err, json: line ? JSON.parse(line) : null });
  });
});

async function rehearse(): Promise<void> {
  const anvil = spawn('anvil', ['--fork-url', FORK, '--chain-id', '31337', '--port', String(PORT), '--block-time', '1', '--hardfork', 'prague', '--prune-history', '100', '--silent'], { stdio: 'ignore' });
  closers.push(() => void anvil.kill());
  const w = await startWorld({ rpcUrl: RPC, log: (l) => console.log(`      ${l}`) });
  closers.push(() => w.close());
  const firstBlock = Number(await (await realFetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }) })).json().then((r: J) => r.result));
  const usd = (n: bigint): string => `$${Number(n) / 1e6}`;

  const app: { handle?: Awaited<ReturnType<typeof createApp>> } = {};
  const page = await serve((req) => app.handle!(req, '198.51.100.7'));
  closers.push(() => page.close());
  const contracts = { RAMP_FACTORY: w.factory, RAMP_TOKEN: w.token, RAMP_MODULE: w.module, RAMP_ALLOW_LIST: w.allowList, RAMP_FACTORY_FROM_BLOCK: String(firstBlock - 60) };
  app.handle = await createApp({
    env: { ...contracts, STRIPE_SECRET_KEY: 'sk_test_rehearsal', STRIPE_WEBHOOK_SECRET: WHSEC, RAMP_RPC_URL: RPC, RAMP_GAS_KEY: GAS_HELPER, RAMP_ORIGIN: page.origin, RAMP_DISCOVERY: w.operators.map((o) => `${o}/.well-known/holdback.json`).join(',') },
    pages: { home: HOME_PAGE, request: REQUEST_PAGE },
    store: memoryStore(),
    vaultIndex: { initial: [], save: () => {} },
    requests: { initial: [], save: () => {} },
    agentIndex: { initial: [], save: () => {} },
  });
  const call = async (path: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: J }> => {
    const r = await realFetch(`${page.origin}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
    return { status: r.status, json: await r.json() };
  };
  const agentEnv = { CROW_APPROVE: page.origin, HOLDBACK_OPERATORS: w.operators.join(','), CREST_RPC: RPC, HOLDBACK_DEPLOYMENT: w.deploymentJson };
  const codeOf = (r: J): string => String(r.url).split('/a/')[1]!.split('#')[0]!;
  const sentIn = (r: J): J => JSON.parse(inflateRawSync(Buffer.from(String(r.url).split('#p=')[1] ?? '', 'base64url')).toString('utf8'));

  const owner = passkey();
  const asked = await run(['setup', '--total', '100', '--per-purchase', '20', '--per-day', '60', '--fund', '100', '--agent-name', 'Rehearsal', '--vault-name', 'Rehearsal vault'], agentEnv);
  check('the agent asks for a budget', asked.code === 0, asked.json?.sentence ?? asked.err);
  const sheet = await call('/r/prepare', { publicKey: owner.spki, code: codeOf(asked.json) });
  check('the owner reads what it approves', sheet.status === 201 && sheet.json.display.every((l: string) => !/base|sepolia|chain|holdback|0\.9/i.test(l)), sheet.json.display ?? sheet.json);
  const landed = await call('/demo/submit', owner.assert(sheet.json.hash));
  const vault = landed.json.vault as Address;
  check('one passkey approval sets up the vault', landed.status === 200 && Boolean(vault), landed.json);
  const grant = (await w.read(vault, VAULT_ABI, 'getGrant', [BigInt(landed.json.grantId)])) as J;
  check('the limits on chain are the ones approved', grant.caps.perSpend === 20n * USD && grant.caps.perPeriod === 60n * USD && grant.caps.lifetime === 100n * USD && !grant.caps.mayDelegate, grant.caps);

  const event = JSON.stringify({ type: 'checkout.session.completed', livemode: false, data: { object: { id: 'cs_test_rehearsal', livemode: false, payment_status: 'paid', currency: 'usd', amount_total: 10_000, payment_intent: 'pi_test_rehearsal', metadata: { vault } } } });
  const t = Math.floor(Date.now() / 1000);
  await call('/webhook', event, { 'stripe-signature': `t=${t},v1=${createHmac('sha256', WHSEC).update(`${t}.${event}`).digest('hex')}` });
  check('the test ramp pays in Crow\'s own test token', (await w.balance(vault)) === 100n * USD, usd(await w.balance(vault)));

  const ready = await run(['ready'], agentEnv);
  check('the agent finds its vault and gets test gas', ready.code === 0 && existsSync(join(folder, 'buy.env')), ready.json ?? ready.err);

  const buy = async (quote: string, scope: string, most: bigint) => {
    const stop = await run([quote, scope, String(most)], agentEnv, true);
    const id = /approve (0x[0-9a-f]{64})/.exec(stop.err)?.[1] ?? String(stop.json?.commitmentId ?? '');
    return { stop, id, approve: (extra: string[] = []) => run(['approve', id, String(most), ...extra], agentEnv, true) };
  };
  const started = Date.now();
  const good = await buy(w.seller.quote, '{"rows":5}', 20n * USD);
  check('a quote stops before paying', good.stop.code === 3 && good.stop.json?.vault?.check?.allows === true, good.stop.json?.fees?.total ?? good.stop.err);
  const before = await w.balance(vault);
  const bought = await good.approve();
  check('a purchase inside the cap is paid and delivered', bought.code === 0 && bought.json?.outcome === 'Released' && before - (await w.balance(vault)) === BigInt(bought.json.paid), { outcome: bought.json?.outcome, paid: bought.json?.paid, seconds: Math.round((Date.now() - started) / 1000), error: bought.json ? undefined : bought.err.slice(-300) });

  const v = await (await import('../../../vault/client/holdback.ts')).viem();
  const seller = new Agent([...w.operators], v.accounts.generatePrivateKey(), crypto.getRandomValues(new Uint8Array(32)), pinOf(w.deployment).domain, pinOf(w.deployment).chain);
  await realFetch(`${w.operators[0]}/v1/faucet`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify({ address: seller.address, amount: '1' }) });
  const demo = (await (await realFetch(`${w.operators[0]}/.well-known/holdback.json`)).json() as J).demo;
  const role = (r: string): string => demo.adjudicators.find((a: J) => a.role === r).address;
  let price = 40n * USD;
  let graceSec = GRACE_SEC;
  let disclosure = 'public';
  const offers: J[] = [];
  const shop = await serve(async (req) => {
    const q = (await req.json()) as J;
    const offer = await seller.offer({
      disclosure, template: 'checks-only', clubId: demo.clubId, seller: seller.address,
      buyer: { address: q.buyer, encryptionPublicKey: q.buyerEncryptionPublicKey }, adjudicators: { primary: role('primary'), fallback: role('fallback'), appeal: role('appeal') },
      price: { token: pinOf(w.deployment).token.id, amount: price.toString() }, deliverable: { kind: 'dataset', description: `three customers, offer ${offers.length + 1}`, format: 'text/csv' },
      checks: [{ id: 'rows', type: 'row_count_range', required: true, min: 3, max: 3 }], cureCap: 0,
      timing: { offerExpiresInSec: 120, fundWithinSec: 180, deliverWithinSec: 240, judgeWithinSec: 60, fallbackWithinSec: 60, appealWindowSec: 0, appealDecideSec: 60, rejectGraceSec: graceSec },
    });
    offers.push(offer);
    return new Response(JSON.stringify({ commitmentId: offer.id, price: offer.terms.price, expiresAt: offer.terms.timing.offerExpiresAt, ...(disclosure === 'public' ? {} : { sealed: (offer as J).posted }) }), { headers: { 'content-type': 'application/json' } });
  });
  closers.push(() => shop.close());

  const atCap = await w.balance(vault);
  const dear = await buy(`${shop.origin}/quote`, '{}', 60n * USD);
  check('above the cap, the dry run says no', dear.stop.json?.vault?.check?.refused === 'OverPerSpend', dear.stop.json?.vault?.check ?? dear.stop.err);
  const refused = await dear.approve();
  check('above the cap, the vault refuses and nothing is paid', refused.code === 5 && refused.json?.refused === 'OverPerSpend' && (await w.balance(vault)) === atCap, refused.json?.said ?? refused.err);

  price = 10n * USD;
  const bad = await buy(`${shop.origin}/quote`, '{}', 20n * USD);
  const following = bad.approve();
  const offer = offers.at(-1)!;
  await seller.waitFor(offer.id, ['Held'], 90_000);
  const heldAt = await w.balance(vault);
  await seller.deliver(offer.terms, new TextEncoder().encode('customer_id\n1\n'));
  await seller.waitFor(offer.id, ['Rejected'], 90_000);
  const hold = (await w.read(vault, VAULT_ABI, 'getOpen', [offer.id])) as J;
  check('a reject holds the price for the grace period', (await w.balance(vault)) === heldAt && hold.amount > 0n, { vault: usd(heldAt), held: usd(price) });
  const ended = await following;
  const after = await w.balance(vault);
  check('after the grace period the price is back, with nothing to sign', ended.json?.outcome === 'Refunded' && after - heldAt === price, { outcome: ended.json?.outcome, vault: usd(after), said: ended.err.split('\n').find((l) => l.includes('"rejected"'))?.slice(0, 200) });
  const closed = (await w.read(vault, VAULT_ABI, 'getOpen', [offer.id])) as J;
  check('the vault counts the deal as ended', closed.amount === 0n, closed);

  graceSec = 600;
  const funded = async () => {
    const deal = await buy(`${shop.origin}/quote`, '{}', 20n * USD);
    const held = await deal.approve(['--stop-after-funding']);
    const made = offers.at(-1)!;
    if (held.code !== 0) throw new Error(`the deal was not funded: ${deal.stop.err.slice(-300)} ${held.err.slice(-300)}`);
    await seller.waitFor(made.id, ['Held'], 90_000);
    return made;
  };
  const rejectedDeal = async () => {
    const made = await funded();
    await seller.deliver(made.terms, new TextEncoder().encode('customer_id\n1\n'));
    await seller.waitFor(made.id, ['Rejected'], 90_000);
    return made;
  };
  const decide = async (asked: J, key: ReturnType<typeof passkey>, takeBack = false) => {
    const p = await call('/r/prepare-action', { code: codeOf(asked), ...(takeBack ? { takeBack } : {}) });
    return p.status === 201 ? call('/demo/submit', key.assert(p.json.hash)) : p;
  };
  const paidIn = async (asked: J, want = 'paid'): Promise<string> => {
    let state = '';
    for (const end = Date.now() + 90_000; Date.now() < end && state !== want; await new Promise((done) => setTimeout(done, 1000))) state = (await call('/r/payment', { code: codeOf(asked) })).json.state;
    return state;
  };
  const toSellerOf = (made: J) => w.balance(made.terms.sellerPayoutAddress);
  const splitOf = async (id: string, toSeller: bigint, extra: string[] = [], signer = seller.account) => {
    const proposed = await run(['split', id, String(toSeller), ...extra], agentEnv, true);
    const proposal = JSON.parse(readFileSync(proposed.json.forTheSeller, 'utf8'));
    const { buyerSignature: _b, sellerSignature: _s, ...split } = proposal; // eslint-disable-line @typescript-eslint/no-unused-vars
    const signed = join(folder, `signed-${Date.now()}.json`);
    writeFileSync(signed, JSON.stringify({ ...proposal, sellerSignature: await signer.signTypedData(typedOf('MutualSettlement', split, seller.domain)) }));
    return run(['split', id, signed], agentEnv, true);
  };

  const first = await rejectedDeal();
  const wanted = await run(['pay-rejected', first.id], agentEnv, true);
  const seen = (await call('/r/check', { code: codeOf(wanted.json ?? { url: wanted.err }) })).json;
  const shown = shownOrder(sentIn(wanted.json), seen.payment.check);
  check('the server never holds the order, and the browser can check it', !JSON.stringify(seen).includes('customers') && shown?.ordered === 'three customers, offer 3' && shown.reasons.join() === 'It has the wrong number of rows.' && shown.opens === 'yes', shown);
  const lied = sentIn(wanted.json);
  lied.deliverable.description = 'a better description';
  check('an order the agent changed is not shown', shownOrder(lied, seen.payment.check) === null, 'nothing shown');
  check('another passkey cannot approve it', (await decide(wanted.json, passkey())).status === 400, 'refused');
  const was = await toSellerOf(first);
  const early = await run(['send-approved', first.id], agentEnv, true);
  check('the agent cannot send it without the owner', early.code === 5 && (await toSellerOf(first)) === was, early.err.slice(0, 120));
  const yes = await decide(wanted.json, owner);
  const state = await paidIn(wanted.json);
  const followed = await run(['resume', first.id], agentEnv, true);
  check('the owner pays for rejected work with the passkey', yes.json.state !== undefined && state === 'paid' && (await toSellerOf(first)) - was === price && followed.json?.outcome === 'Released' && /customer_id/.test(String(followed.json?.work)), { first: yes.json.state, then: state, outcome: followed.json?.outcome, work: followed.json?.work, detail: yes.json.detail });
  check('the same request works once', (await decide(wanted.json, owner)).status === 400, 'refused');

  const second = await rejectedDeal();
  const lie = await splitOf(second.id, 4n * USD, [], v.accounts.privateKeyToAccount(v.accounts.generatePrivateKey()));
  check('a split the seller did not sign is refused', lie.code === 1, lie.err.trim().slice(0, 200));
  const offered = await splitOf(second.id, 4n * USD);
  const shares = (await call('/r/check', { code: codeOf(offered.json ?? { url: offered.err }) })).json.payment;
  const [vaultWas, sellerWas] = [await w.balance(vault), await toSellerOf(second)];
  await decide(offered.json, owner);
  const splitState = await paidIn(offered.json);
  check('the owner splits the money after a reject', shares.toSeller === '$4.00' && shares.toVault === '$6.00' && shares.file === true && splitState === 'paid' && (await toSellerOf(second)) - sellerWas === 4n * USD && (await w.balance(vault)) - vaultWas === 6n * USD, { shown: [shares.toSeller, shares.toVault], state: splitState });

  const late = await funded();
  const soon = await splitOf(late.id, 3n * USD);
  const before2 = [await w.balance(vault), await toSellerOf(late)] as const;
  const waiting = (await call('/r/check', { code: codeOf(soon.json ?? { url: soon.err }) })).json.payment;
  await decide(soon.json, owner);
  const lateState = await paidIn(soon.json);
  check('the owner splits before anything is delivered, and the fee comes back', waiting.stage === 'waiting' && waiting.file === false && waiting.feeBack === true && lateState === 'paid' && (await toSellerOf(late)) - before2[1] === 3n * USD && (await w.balance(vault)) - before2[0] === 8n * USD, { stage: waiting.stage, file: waiting.file, state: lateState });

  disclosure = 'private';
  const secret = await rejectedDeal();
  const asked2 = await run(['pay-rejected', secret.id], agentEnv, true);
  const hidden = (await call('/r/check', { code: codeOf(asked2.json ?? { url: asked2.err }) })).json;
  const order = shownOrder(sentIn(asked2.json), hidden.payment.check);
  check('a private deal shows its order in the browser only', !JSON.stringify(hidden).includes('customers') && order !== null && /three customers/.test(order.ordered), { ...order, note: asked2.err.trim().slice(0, 160) });
  const secretWas = await toSellerOf(secret);
  outage.on = true;
  await decide(asked2.json, owner);
  const unsent = (await call('/r/payment', { code: codeOf(asked2.json) })).json.state;
  const back = await decide(asked2.json, owner, true);
  const gone = await paidIn(asked2.json, 'taken-back');
  outage.on = false;
  const tried = await run(['send-approved', secret.id], agentEnv, true);
  check('the owner takes an approval back, and then nobody can send it', ['sending', 'waiting'].includes(unsent) && gone === 'taken-back' && tried.code === 5 && (await toSellerOf(secret)) === secretWas, { unsent, gone, agent: tried.err.slice(0, 100), detail: back.json.detail });
  const secondAsk = await run(['pay-rejected', secret.id], agentEnv, true);
  outage.on = true;
  await decide(secondAsk.json, owner);
  const byAgent = await run(['send-approved', secret.id], agentEnv, true);
  outage.on = false;
  check('the agent sends what the owner approved when the page cannot', byAgent.code === 0 && byAgent.json?.sent === true, byAgent.json ?? byAgent.err.slice(0, 300));
  const privatePaid = await paidIn(secondAsk.json);
  check('the owner pays for rejected work in a private deal', privatePaid === 'paid' && (await toSellerOf(secret)) - secretWas === price, privatePaid);

  const left = await w.balance(vault);
  const whole = left / USD;
  const out = await run(['request', `action=withdraw&vault=${vault}&usd=${whole}`], agentEnv);
  const withdraw = async (key: ReturnType<typeof passkey>) => {
    const p = await call('/r/prepare-action', { code: codeOf(out.json) });
    return call('/demo/submit', key.assert(p.json.hash));
  };
  const thief = await withdraw(passkey());
  check('another passkey cannot withdraw', thief.status === 400 && (await w.balance(vault)) === left, thief.json.detail);
  const paid = await withdraw(owner);
  check('the owner withdraws with its passkey', paid.status === 200 && (await w.balance(vault)) === left - whole * USD, paid.json.payout ?? paid.json);

  if (process.env['REHEARSAL_HOLD']) {
    console.log(`The world stays up at ${RPC}. Its contracts:\n${Object.entries(contracts).map(([k, x]) => `${k}=${x}`).join(' ')}`);
    await new Promise((done) => process.once('SIGINT', done));
  }
  if (w.errors.length) console.log(`operator errors: ${w.errors.slice(0, 5).join(' | ')}`);
}

await rehearse().catch((e: Error) => check('the rehearsal runs to its end', false, e.stack ?? e.message));
for (const c of closers.reverse()) await Promise.resolve(c()).catch(() => undefined);
console.log(`${steps.filter((s) => s.pass).length} of ${steps.length} steps passed`);
process.exit(steps.every((s) => s.pass) ? 0 : 1);

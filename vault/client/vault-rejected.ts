import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { askEach } from './ask-each.ts';
import { crestAbi, encode, verify, viem, type J } from './holdback.ts';
import { VaultBuyer, type Hex } from './vault-buyer.ts';

const USAGE = `Only your principal can pay for work the adjudicator rejected, or agree a split that pays the seller. These commands ask for it.
  vault-buy pay-rejected <commitment ID>                                   prints an approval link for your principal
  vault-buy split <commitment ID> <base units to the seller> [--no-file]   writes the split for the seller to sign: split-<commitment ID>.json
  vault-buy split <commitment ID> <the file the seller signed>             prints an approval link for your principal
  vault-buy send-approved <commitment ID>                                  sends what your principal approved, if the page has not
A split works at any time before the deal ends, so also for late or part-finished work. With --no-file the seller keeps the file.
Run them with node --env-file=buy.env. Then follow the deal with vault-buy resume <commitment ID>.`;

const APPROVE = (process.env['CROW_APPROVE'] || 'https://approve.crow.direct').replace(/\/+$/, '');
const LATEST_SEC = 7200;
const fail = (why: string, code = 2): never => { console.error(why.replace(/[^\x20-\x7e\n]/g, '?').slice(0, 1200)); process.exit(code); };
const env = (k: string): string => process.env[k] || fail(`${k} is not set: run with --env-file=buy.env`);
const [cmd, idRaw, what, option] = process.argv.slice(2);
if (idRaw === '--help' || !/^0x[0-9a-fA-F]{64}$/.test(idRaw ?? '')) fail(USAGE, idRaw === '--help' ? 0 : 2);
const id = idRaw!.toLowerCase() as Hex;

const v = await viem();
const { typedOf, freshNonce, latestDelivery, jcsHash } = await verify();
const keyFile = JSON.parse(readFileSync(env('CREST_KEY_FILE'), 'utf8')) as { privateKey: Hex };
const account = v.accounts.privateKeyToAccount(keyFile.privateKey);
const vault = env('CREST_VAULT').toLowerCase();
const module = env('CREST_MODULE').toLowerCase();
const operators = env('HOLDBACK_OPERATORS').split(',').map((s) => s.trim()).filter(Boolean);
const MODULE = crestAbi('HoldbackModule');
const chainId = await v.createPublicClient({ transport: v.http(env('CREST_RPC')) }).getChainId();
if (chainId !== 84532 && chainId !== 31337) fail(`CREST_RPC answers chain ${chainId}: only Base Sepolia or a local chain`);
const dealSecret = (JSON.parse(readFileSync(env('CREST_DEAL_KEY_FILE'), 'utf8')) as { encryptionSecretKey: string }).encryptionSecretKey;
const vb = new VaultBuyer({ v, operators, vault, module, chainId, agentKey: keyFile.privateKey, dealSecret, store: env('CREST_STORE'), expect: {}, moduleAbi: MODULE, log: (l) => console.error(l) });
const { agent } = await vb.connect();
const askFile = join(process.cwd(), `approval-${id}.json`);
const splitFile = join(process.cwd(), `split-${id}.json`);
const wrapped = (data: string, signature: string) => v.encodeAbiParameters([{ type: 'address' }, { type: 'bytes' }, { type: 'bytes' }], [module, data, signature]);
agent.account = {
  address: vault,
  signTypedData: async (typed: J) => {
    if (typed.primaryType !== 'ReadToken') return fail('the vault signs only a request to read its own deal here');
    const t = typed.message;
    return wrapped(v.encodeFunctionData({ abi: MODULE, functionName: 'readMessage', args: [{ viewer: t.viewer, commitmentId: t.commitmentId, hasAudience: t.hasAudience, audience: t.audience, nonce: t.nonce, expiresAt: t.expiresAt }] }), await account.signTypedData(typed));
  },
};

const OPEN = ['Held', 'Delivered', 'Judging', 'FallbackJudging', 'Escalated', 'Rejected'];
interface Standing { terms: J; posted: J; until: number; rejected: boolean }
async function standing(): Promise<Standing> {
  const state = (await agent.trusted(`/v1/commitments/${id}`, (x: J) => ({ is: x.escrowState, ends: x.deadlines?.rejectGraceEndsAt ?? null }))) as J;
  const rejected = state.is === 'Rejected';
  if (!(cmd === 'split' ? OPEN : ['Rejected']).includes(state.is)) fail(`the deal is ${state.is}: there is nothing to ask for`, 3);
  const latest = Math.floor(Date.now() / 1000) + LATEST_SEC;
  const until = rejected ? Math.min(Math.floor(Date.parse(String(state.ends)) / 1000), latest) : latest;
  const { id: _id, signatures: _s, adjudicatorAcceptance: _a, ...terms } = await vb.contract(id); // eslint-disable-line @typescript-eslint/no-unused-vars
  const posted = await agent.trusted(`/v1/commitments/${id}/events?limit=200`, (x: J) => latestDelivery(x.items));
  return { terms, posted, until, rejected };
}
const iso = (s: number) => new Date(s * 1000).toISOString().replace('.000Z', 'Z');

async function ask(message: J, { terms, posted, rejected }: Standing, extra: Record<string, string>): Promise<void> {
  const { deliverable, acceptance, ...rest } = terms;
  const pruned = { ...rest, prunedTerms: { deliverableHash: jcsHash(deliverable), acceptanceHash: jcsHash(acceptance) } };
  const records = rejected ? ((await agent.signedRecords(id, terms, String(posted.deliveryHash)).catch(() => [])) as J[]) : [];
  const record = records.find((r) => r.aggregate?.decision === 'reject');
  if (rejected && !record) console.error("The judges' reasons could not be read, so your principal's page will say that it cannot show them.");
  const { recordHash, signature: recordSig, recordUri: _u, ...recordBody } = record ?? {}; // eslint-disable-line @typescript-eslint/no-unused-vars
  const until = Math.floor(Date.parse(message.expiresAt) / 1000);
  const agentSig = await account.signTypedData(typedOf(message.type, message, agent.domain));
  writeFileSync(askFile, `${JSON.stringify({ message, agentSig, ...extra })}\n`, { mode: 0o600 });
  const query = new URLSearchParams({
    action: message.type === 'EarlyAccept' ? 'pay-rejected' : 'split', vault, deal: id, nonce: message.nonce, until: String(until), agentSig, terms: Buffer.from(JSON.stringify(pruned)).toString('base64url'),
    ...(record ? { record: String(recordHash), recordSig: String(recordSig) } : {}), ...extra,
  }).toString();
  const signature = await account.signMessage({ message: `Crow request\n${query}\nexpires ${until}` });
  const res = await fetch(`${APPROVE}/requests`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query, agent: account.address, expiresAt: until, signature }), signal: AbortSignal.timeout(60_000) });
  const out = (await res.json().catch(() => ({}))) as J;
  if (!res.ok) fail(`${APPROVE} answered ${res.status}: ${String(out?.detail ?? '')}`, 1);
  if (!String(out.url ?? '').startsWith(`${APPROVE}/a/`)) fail(`${APPROVE} answered no link on its own origin: nothing to send`, 1);
  const shown = deflateRawSync(Buffer.from(JSON.stringify({ deliverable, acceptance, ...(record ? { record: recordBody } : {}) }))).toString('base64url');
  console.log(JSON.stringify({ sentence: out.sentence, url: `${out.url}#p=${shown}`, expiresAt: out.expiresAt, decideBy: message.expiresAt, next: `Send your principal the whole link, with the part after the #: it holds the order, which Crow does not see. Then run vault-buy resume ${id}. ${rejected ? 'If they do nothing, the price comes back to the vault.' : 'If they do nothing, the deal goes on as before.'}` }));
}

if (cmd === 'pay-rejected') {
  const now = await standing();
  await ask({ type: 'EarlyAccept', commitmentId: id, buyer: vault, attempt: Number(now.posted.attempt), deliveryHash: String(now.posted.deliveryHash).toLowerCase(), afterReject: true, nonce: freshNonce(), expiresAt: iso(now.until) }, now, {});
} else if (cmd === 'split' && /^[1-9][0-9]{0,29}$/.test(what ?? '')) {
  const { terms, posted, until, rejected } = await standing();
  const price = BigInt(terms.price.amount), toSeller = BigInt(what!);
  if (toSeller >= price) fail(`the seller's share must be below the price, ${price} base units`);
  if (option !== undefined && option !== '--no-file') fail(USAGE);
  const releaseKey = Boolean(posted) && option !== '--no-file';
  if (!releaseKey) console.error('In this split the vault does not get the file.');
  const pay = (to: string, amount: bigint) => ({ to: to.toLowerCase(), amount: { token: terms.price.token, amount: amount.toString() } });
  const message = { type: 'MutualSettlement', commitmentId: id, deliveryHash: posted ? String(posted.deliveryHash).toLowerCase() : null, payouts: [pay(terms.sellerPayoutAddress, toSeller), pay(terms.buyerPaymentAddress, price - toSeller)], releaseKey, afterReject: rejected, nonce: freshNonce(), expiresAt: iso(until) };
  writeFileSync(splitFile, `${JSON.stringify({ ...message, buyerSignature: null, sellerSignature: null }, null, 2)}\n`, { mode: 0o600 });
  console.log(JSON.stringify({ forTheSeller: splitFile, next: `Ask the seller to sign this settlement and fill in sellerSignature. Then run vault-buy split ${id} <the signed file> before ${message.expiresAt}.` }));
} else if (cmd === 'split' && what && existsSync(what)) {
  const { buyerSignature: _b, sellerSignature, ...message } = JSON.parse(readFileSync(what, 'utf8')) as J; // eslint-disable-line @typescript-eslint/no-unused-vars
  if (!/^0x[0-9a-fA-F]{130}$/.test(String(sellerSignature)) || message.type !== 'MutualSettlement' || String(message.commitmentId).toLowerCase() !== id) fail('that file is not this deal\'s split with the seller\'s signature');
  const now = await standing();
  const share = message.payouts.find((p: J) => String(p.to).toLowerCase() === String(now.terms.sellerPayoutAddress).toLowerCase());
  await ask(message, now, { toSeller: String(share?.amount?.amount ?? ''), file: message.releaseKey === true ? '1' : '0', sellerSig: String(sellerSignature) });
} else if (cmd === 'send-approved') {
  if (!existsSync(askFile)) fail(`no ${askFile}: ask your principal first`);
  const saved = JSON.parse(readFileSync(askFile, 'utf8')) as J;
  const enc = await encode();
  const accept = saved.message.type === 'EarlyAccept';
  const view = accept ? enc.earlyAcceptView({ ...saved.message, signature: '0x' }) : enc.mutualView({ ...saved.message, buyerSignature: '0x', sellerSignature: '0x' });
  const data = v.encodeFunctionData({ abi: MODULE, functionName: accept ? 'principalAcceptMessage' : 'principalMutualMessage', args: [id, vault, view] });
  const signature = wrapped(data, saved.agentSig);
  const body = accept ? { ...saved.message, signature } : { ...saved.message, buyerSignature: signature, sellerSignature: saved.sellerSig };
  const key = randomBytes(16).toString('hex');
  const chain = v.createPublicClient({ transport: v.http(env('CREST_RPC')) });
  const rules = await chain.readContract({ address: module, abi: MODULE, functionName: 'RULES' });
  const DEAL = v.parseAbi(['struct Deal { uint8 stage; uint8 attempt; uint40 t1; uint144 seedTag; uint8 reason; uint8 decider; }', 'function dealOf(bytes32 id) view returns (Deal)']);
  const moved = async () => [5, 7].includes(Number(((await chain.readContract({ address: rules, abi: DEAL, functionName: 'dealOf', args: [id] })) as J).stage));
  const { moved: sent, said } = await askEach(operators, async (api) => {
    const res = await fetch(`${api}/v1/commitments/${id}/${accept ? 'accept' : 'settlements'}`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key }, body: JSON.stringify(body), signal: AbortSignal.timeout(90_000) });
    const out = (await res.json().catch(() => ({}))) as J;
    return { ok: res.ok, said: `${res.status} ${String(out?.detail ?? '').slice(0, 300)}` };
  }, moved);
  if (!sent) fail(`no operator took it. It needs your principal's approval first.\n${said.join('\n')}`, 5);
  console.log(JSON.stringify({ sent: true }));
} else fail(USAGE);
process.exit(0);

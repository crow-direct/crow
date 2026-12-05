import { createPublicClient, createWalletClient, encodeAbiParameters, http, keccak256, parseAbi } from 'viem';
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';
import { readFileSync } from 'node:fs';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { connectOwner } from '../src/owner.ts';
import { challengeOf, publicKeyFromSpki } from '../src/webauthn.ts';
import { checkRequest } from '../src/request.ts';

const rpcUrl = process.env['FORK_RPC_URL'] ?? 'http://127.0.0.1:8546';
const anvilKey = `0x${Buffer.from(mnemonicToAccount('test test test test test test test test test test test junk').getHdKey().privateKey!).toString('hex')}` as const;
const repo = new URL('../../../', import.meta.url);
const vaultFactory = (JSON.parse(readFileSync(new URL('vault/deployments/11155111.json', repo), 'utf8')) as { factory: `0x${string}` }).factory;
const token = (JSON.parse(readFileSync(new URL('contracts/deployments/sepolia.json', repo), 'utf8')) as { token: { address: `0x${string}` } }).token.address;
const owner = await connectOwner({
  rpcUrl,
  gasKey: anvilKey,
  vaultFactory,
  token,
  module: (JSON.parse(readFileSync(new URL('vault/deployments/11155111.json', repo), 'utf8')) as { holdbackModule: `0x${string}` }).holdbackModule,
  allowList: (JSON.parse(readFileSync(new URL('vault/deployments/11155111.json', repo), 'utf8')) as { allowList: `0x${string}` }).allowList,
  topUpWei: 50_000_000_000_000_000n,
  factoryFromBlock: BigInt((JSON.parse(readFileSync(new URL('vault/deployments/11155111.json', repo), 'utf8')) as { checkedAtBlock: number }).checkedAtBlock - 5000),
});

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const key = publicKeyFromSpki(new Uint8Array(publicKey.export({ format: 'der', type: 'spki' })));
const { account, vault } = await owner.register(key);
console.log('account', account, 'vault', vault);

const passkey = (hash: `0x${string}`) => {
  const authenticatorData = new Uint8Array([...createHash('sha256').update('localhost').digest(), 0x05, 0, 0, 0, 1]);
  const clientDataJSON = JSON.stringify({ type: 'webauthn.get', challenge: challengeOf(hash), origin: 'http://localhost:8790', crossOrigin: false });
  const data = new Uint8Array([...authenticatorData, ...createHash('sha256').update(clientDataJSON).digest()]);
  return { authenticatorData, clientDataJSON, signature: new Uint8Array(sign('sha256', data, { key: privateKey, dsaEncoding: 'der' })) };
};

const g = await owner.prepare(account, vault, { kind: 'grant', perPurchase: '500', perDay: '1000', total: '2000', days: '90' });
console.log('older vault, its next approval adds payments:', g.display.some((l) => l.includes('Crow purchases')));
console.log(g.display.join(' | '));
const gr = await owner.submit(g.hash, passkey(g.hash));
console.log('grant landed', gr.tx, 'agent', gr.agent);

const mintAbi = [{ type: 'function', name: 'mint', stateMutability: 'nonpayable', inputs: [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }], outputs: [] }] as const;
const w = createWalletClient({ account: privateKeyToAccount(anvilKey), transport: http(rpcUrl) });
await w.writeContract({ address: token, abi: mintAbi, functionName: 'mint', args: [vault, 2_500_000_000n], chain: null });
await new Promise((r) => setTimeout(r, 1500));
console.log('balance after test deposit', await owner.balance(vault));

const wd = await owner.prepare(account, vault, { kind: 'withdraw', usd: '300' });
const wr = await owner.submit(wd.hash, passkey(wd.hash));
console.log('withdraw landed', wr.tx, 'balance', await owner.balance(vault));

const bad = await owner.prepare(account, vault, { kind: 'withdraw', usd: '100' });
const other = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const forged = passkey(bad.hash);
const data = new Uint8Array([...forged.authenticatorData, ...createHash('sha256').update(forged.clientDataJSON).digest()]);
forged.signature = new Uint8Array(sign('sha256', data, { key: other.privateKey, dsaEncoding: 'der' }));
try {
  await owner.submit(bad.hash, forged);
  console.log('FAIL: a stranger passkey was accepted');
  process.exitCode = 1;
} catch (e) {
  console.log('stranger passkey refused:', (e as Error).message.slice(0, 120));
}
console.log('balance at end', await owner.balance(vault));

const second = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const signWith = (hash: `0x${string}`) => {
  const authenticatorData = new Uint8Array([...createHash('sha256').update('localhost').digest(), 0x05, 0, 0, 0, 1]);
  const clientDataJSON = JSON.stringify({ type: 'webauthn.get', challenge: challengeOf(hash), origin: 'http://localhost:8790', crossOrigin: false });
  const data = new Uint8Array([...authenticatorData, ...createHash('sha256').update(clientDataJSON).digest()]);
  return { authenticatorData, clientDataJSON, signature: new Uint8Array(sign('sha256', data, { key: second.privateKey, dsaEncoding: 'der' })) };
};
const AGENT = privateKeyToAccount(`0x${createHash('sha256').update(String(Date.now())).digest('hex')}`).address;
const req = checkRequest(new URLSearchParams(`agent=${AGENT}&org=Acme%20Robotics&total=2000&perPurchase=500&perDay=1000&days=90&fund=2500`)).request;
const setup = await owner.setup(publicKeyFromSpki(new Uint8Array(second.publicKey.export({ format: 'der', type: 'spki' }))), req);
console.log('one-approval setup:', setup.display.join(' | '));
const done = await owner.submit(setup.hash, signWith(setup.hash));
console.log('setup landed in one request', done.tx, 'vault', done.vault, 'agent', done.agent);
const b = await owner.budget(done.vault, done.grantId!);
console.log('budget total', b.total, 'spent', b.spent, 'paused', b.paused);
if (b.total !== 2_000_000_000n) { console.log('FAIL: budget total is wrong'); process.exitCode = 1; }

const found = await owner.findForAgent(AGENT);
const mine = found.find((f) => f.vault.toLowerCase() === done.vault.toLowerCase());
console.log('agent lookup found', found.length, 'vault(s); this one:', Boolean(mine), 'grant matches:', mine?.grant === done.grantId!.toString());
if (!mine) { console.log('FAIL: agent lookup missed the vault'); process.exitCode = 1; }
console.log('payments on after one-approval setup:', mine?.paymentsOn, '| sheet says so:', setup.display.some((l) => l.includes('Crow purchases')));
if (!mine?.paymentsOn) { console.log('FAIL: setup did not turn on payments'); process.exitCode = 1; }
const gas = await owner.gasForAgent(AGENT);
console.log('test gas for the agent:', gas.sent, 'wei sent, balance', gas.balance);
if (gas.sent === 0n) { console.log('FAIL: no gas sent'); process.exitCode = 1; }
try { await owner.gasForAgent('0x3333333333333333333333333333333333333333'); console.log('FAIL: gas went to an unknown agent'); process.exitCode = 1; } catch (e) { console.log('unknown agent refused gas:', (e as Error).message); }
const principal = await owner.principalOf(done.vault);
const lim = await owner.prepare(principal, done.vault, { kind: 'limits', grant: done.grantId!, total: '5000' });
console.log('limits sheet:', lim.display.join(' | '));
await owner.submit(lim.hash, signWith(lim.hash));
const after = await owner.budget(done.vault, done.grantId!);
console.log('total after change', after.total);
if (after.total !== 5_000_000_000n) { console.log('FAIL: limit change did not land'); process.exitCode = 1; }
const pz = await owner.prepare(principal, done.vault, { kind: 'pause', grant: done.grantId!, paused: true });
await owner.submit(pz.hash, signWith(pz.hash));
console.log('paused after pause', (await owner.budget(done.vault, done.grantId!)).paused);

const TEST_SELLER = '0x143688fa3886debfb55294a0d8ab12daf55ef4dc,0x7c40a6762e59a3a14f9dd9d1a3a302cf54579647,0x6d7cc8921fa0b40ea2bb8c0d10186141f18f3b44,0x0cfd32d2708d46395f680ffb704d34790648d796';
const allowList = (JSON.parse(readFileSync(new URL('vault/deployments/11155111.json', repo), 'utf8')) as { allowList: `0x${string}` }).allowList;
const cpOf = (e: string) => keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'address' }], e.split(',') as [`0x${string}`, `0x${string}`, `0x${string}`, `0x${string}`]));
const reads = createPublicClient({ transport: http(rpcUrl) });
const allowed = (grant: bigint) => reads.readContract({ address: allowList, abi: parseAbi(['function allowed(address,uint256,bytes32) view returns (bool)']), functionName: 'allowed', args: [done.vault, grant, cpOf(TEST_SELLER)] });
const sl = await owner.prepare(principal, done.vault, { kind: 'sellers', grant: done.grantId!, add: [TEST_SELLER], remove: [] });
console.log('sellers sheet:', sl.display.join(' | '));
await owner.submit(sl.hash, signWith(sl.hash));
console.log('test seller approved on the old budget:', await allowed(done.grantId!));
if (!(await allowed(done.grantId!))) { console.log('FAIL: seller not added'); process.exitCode = 1; }

const newAgent = privateKeyToAccount(`0x${createHash('sha256').update(`new ${Date.now()}`).digest('hex')}`).address;
const newRules = `0x${createHash('sha256').update('rules v2').digest('hex')}` as `0x${string}`;
const nb = await owner.prepare(principal, done.vault, { kind: 'budget', agent: newAgent, rules: newRules, from: done.grantId!, close: true, sellers: [TEST_SELLER] });
console.log('new budget sheet:', nb.display.join(' | '));
await owner.submit(nb.hash, signWith(nb.hash));
const { bindingOf, viemReads } = await import('../../../examples/procure-chain.ts');
const bind = await bindingOf(viemReads(rpcUrl, done.vault), newAgent, newRules, Math.floor(Date.now() / 1000));
const old = await owner.budget(done.vault, done.grantId!);
console.log("runner's check on the new budget:", JSON.stringify(bind), '| old budget closed:', old.closed);
if (!bind.ok && !String((bind as { reason?: string }).reason).includes('paused')) { console.log('FAIL: runner refuses the new budget'); process.exitCode = 1; }
if (!old.closed) { console.log('FAIL: old budget still open'); process.exitCode = 1; }
const newGrant = BigInt(keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'address' }, { type: 'bytes32' }], [1n, newAgent, newRules])));
console.log('test seller approved on the new budget:', await allowed(newGrant));
try { await owner.prepare(principal, done.vault, { kind: 'budget', agent: newAgent, from: done.grantId!, close: false, sellers: [] }); console.log('FAIL: reused key accepted'); process.exitCode = 1; } catch (e) { console.log('reused key refused:', (e as Error).message); }

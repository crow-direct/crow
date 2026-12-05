import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createWalletClient, http, parseAbi, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { bindingOf, viemReads } from '../../../examples/procure-chain.ts';
import { connectOwner } from '../src/owner.ts';
import { PINNED_ALLOW_LIST, PINNED_FACTORY, PINNED_FACTORY_CHECKED_AT, PINNED_MODULE, PINNED_TOKEN } from '../src/pins.ts';
import { checkRequest } from '../src/request.ts';
import { challengeOf, publicKeyFromSpki } from '../src/webauthn.ts';

const out = process.argv[2];
const seller = process.argv[3];
if (!out || !seller) throw new Error('usage: node scripts/runner-setup-live.ts <folder> <payout,adjudicator,fallback,appeal>');
const rpcUrl = process.env['RAMP_RPC_URL']!;
const gasKey = process.env['RAMP_GAS_KEY'] as Hex;

const owner = await connectOwner({ rpcUrl, gasKey, vaultFactory: PINNED_FACTORY, token: PINNED_TOKEN, module: PINNED_MODULE, allowList: PINNED_ALLOW_LIST, topUpWei: 3_000_000_000_000_000n, factoryFromBlock: BigInt(PINNED_FACTORY_CHECKED_AT) });

const rulesText = `{"version":1,"note":"runner rehearsal ${new Date().toISOString()}"}\n`;
const rules = `0x${createHash('sha256').update(rulesText).digest('hex')}` as Hex;
const agentKey = generatePrivateKey();
const agent = privateKeyToAccount(agentKey).address;
const passkey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const signWith = (hash: Hex) => {
  const authenticatorData = new Uint8Array([...createHash('sha256').update('approve.crow.direct').digest(), 0x05, 0, 0, 0, 1]);
  const clientDataJSON = JSON.stringify({ type: 'webauthn.get', challenge: challengeOf(hash), origin: 'https://approve.crow.direct', crossOrigin: false });
  const data = new Uint8Array([...authenticatorData, ...createHash('sha256').update(clientDataJSON).digest()]);
  return { authenticatorData, clientDataJSON, signature: new Uint8Array(sign('sha256', data, { key: passkey.privateKey, dsaEncoding: 'der' })) };
};

const params = new URLSearchParams({ agent, agentName: 'Runner rehearsal', total: '50', perPurchase: '10', perDay: '20', days: '30', fund: '10', rules });
params.append('seller', seller);
const req = checkRequest(params);
console.log('page summary:', req.summary.join(' | '));
const setup = await owner.setup(publicKeyFromSpki(new Uint8Array(passkey.publicKey.export({ format: 'der', type: 'spki' }))), req.request);
console.log('approval sheet:', setup.display.join(' | '));
const done = await owner.submit(setup.hash, signWith(setup.hash));
console.log('setup landed', done.tx, 'vault', done.vault);

const binding = await bindingOf(viemReads(rpcUrl, done.vault), agent, rules, Math.floor(Date.now() / 1000));
console.log("runner's budget check:", JSON.stringify(binding));
if (!binding.ok) process.exitCode = 1;

const relayer = createWalletClient({ account: privateKeyToAccount(gasKey), transport: http(rpcUrl) });
await relayer.writeContract({ address: PINNED_TOKEN, abi: parseAbi(['function mint(address to, uint256 amount)']), functionName: 'mint', args: [done.vault, 10_000_000n], chain: null });
const gas = await owner.gasForAgent(agent);
console.log('agent gas sent (wei):', gas.sent.toString());

mkdirSync(out, { recursive: true, mode: 0o700 });
const r = () => randomBytes(32).toString('base64url');
writeFileSync(join(out, 'agent.json'), JSON.stringify({ privateKey: agentKey, encryptionSecretKey: r() }), { mode: 0o600 });
writeFileSync(join(out, 'deal-key.json'), JSON.stringify({ encryptionSecretKey: r() }), { mode: 0o600 });
writeFileSync(join(out, 'buy.env'), [
  'HOLDBACK_OPERATORS=https://api.crow.direct,https://api2.crow.direct',
  `CREST_RPC=${rpcUrl.startsWith('https://ethereum-sepolia-rpc.publicnode.com') ? rpcUrl : 'https://ethereum-sepolia-rpc.publicnode.com'}`,
  `CREST_VAULT=${done.vault}`,
  `CREST_MODULE=${PINNED_MODULE}`,
  'CREST_BUYER=vault',
  `CREST_STORE=${join(out, 'deals')}`,
  `CREST_KEY_FILE=${join(out, 'agent.json')}`,
  `CREST_DEAL_KEY_FILE=${join(out, 'deal-key.json')}`,
  `CREST_GAS_KEY=${agentKey}`,
].join('\n') + '\n', { mode: 0o600 });
console.log(JSON.stringify({ vault: done.vault, agent, rules }));
